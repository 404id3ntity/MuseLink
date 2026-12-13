use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use super::{
    CURSOR_TTL, DEFAULT_RESULTS, MAX_RESULTS, Query, SearchError, SearchHit, SearchRequest,
    SearchResponse, SearchScope, add_hit, check_cancel,
};

pub(crate) const PREFIX: &str = "mx-";
const MAX_PAGES: usize = 16;
const MAX_PAGES_PER_PRINCIPAL: usize = 4;
const MAX_REFILLS_PER_PAGE: usize = 8;
const MAX_EMITTED_TRACKED: usize = 4096;

/// Stable scope + index-generation binding for a mixed-search cursor chain.
///
/// Intentionally avoids probing directory mtimes or SMB `directory_id`s on every page:
/// - Root directory mtime changes on any unrelated file edit in that root, which would
///   spuriously break pagination.
/// - Synchronous SMB `directory_id` / `symlink_metadata` probes stall local search when
///   a share is slow/offline and fail on NAS/SMB servers without `GetFileInformationByHandle`.
/// Instead, invalidation is driven by explicit index/policy generations (`local_generation`,
/// `network_generation`), `AccessRuntime::invalidate_search()`, and per-hit live `valid(hit)`
/// validation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Binding {
    principal: Option<String>,
    query: u64,
    roots: Vec<(String, PathBuf)>,
    local_generation: u64,
    network_generation: u64,
}

impl Binding {
    pub(crate) fn new(
        principal: Option<&str>,
        request: &SearchRequest,
        roots: &BTreeMap<String, PathBuf>,
        local_generation: u64,
        network_generation: u64,
    ) -> Result<Self, SearchError> {
        let query = Query::normalized_signature(request)?;
        Ok(Self {
            principal: principal.map(str::to_owned),
            query,
            roots: roots.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            local_generation,
            network_generation,
        })
    }
    pub(crate) fn update_generations(&mut self, local_generation: u64, network_generation: u64) {
        self.local_generation = local_generation;
        self.network_generation = network_generation;
    }
}

struct Stream {
    hits: VecDeque<SearchHit>,
    next_cursor: Option<String>,
    /// Sticky completeness across all pages fetched from this stream.
    complete: bool,
    scanning: bool,
    retry_after_ms: Option<u32>,
    scopes: Vec<SearchScope>,
    backend: &'static str,
}

impl Stream {
    fn from_response(resp: SearchResponse) -> Self {
        Self {
            hits: resp.hits.into(),
            next_cursor: resp.next_cursor,
            complete: resp.complete,
            scanning: resp.scanning,
            retry_after_ms: resp.retry_after_ms,
            scopes: resp.scopes,
            backend: resp.backend,
        }
    }

    fn apply_refill(&mut self, resp: SearchResponse) {
        self.hits.extend(resp.hits);
        self.next_cursor = resp.next_cursor;
        // Once any page of a stream is incomplete, the merged result cannot claim completeness.
        self.complete &= resp.complete;
        self.scanning |= resp.scanning;
        self.retry_after_ms = match (self.retry_after_ms, resp.retry_after_ms) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        if !resp.scopes.is_empty() {
            self.scopes = resp.scopes;
        }
    }

    fn has_more(&self) -> bool {
        !self.hits.is_empty() || self.next_cursor.is_some()
    }
}

struct PageState {
    token: String,
    binding: Binding,
    streams: [Stream; 2],
    emitted: BTreeSet<(String, String)>,
    drifted: bool,
    expires: Instant,
}

#[derive(Default)]
pub(crate) struct Pages {
    inner: Mutex<VecDeque<PageState>>,
}

impl Pages {
    pub(crate) fn clear(&self) {
        self.inner.lock().unwrap().clear();
    }

    pub(crate) fn page<F, G, V>(
        &self,
        request: &SearchRequest,
        binding: Binding,
        cancel: &AtomicBool,
        mut fetch: F,
        current_generations: G,
        valid: V,
    ) -> Result<SearchResponse, SearchError>
    where
        F: FnMut(usize, &SearchRequest) -> Result<SearchResponse, SearchError>,
        G: Fn() -> (u64, u64),
        V: Fn(&SearchHit) -> bool,
    {
        check_cancel(cancel)?;
        let limit = request.limit.unwrap_or(DEFAULT_RESULTS);
        if !(1..=MAX_RESULTS).contains(&limit) {
            return Err(SearchError::Invalid);
        }

        let now = Instant::now();
        let mut state = if let Some(cursor) = request.cursor.as_deref() {
            if request.refresh {
                return Err(SearchError::Invalid);
            }
            if !cursor.starts_with(PREFIX) {
                return Err(SearchError::CursorExpired);
            }
            let mut guard = self.inner.lock().unwrap();
            guard.retain(|page| page.expires > now);
            let pos = guard
                .iter()
                .position(|page| page.token == cursor)
                .ok_or(SearchError::CursorExpired)?;
            // Single-use cursor: pop immediately so concurrent or replayed requests fail closed.
            let page = guard.remove(pos).ok_or(SearchError::CursorExpired)?;
            drop(guard);
            if page.binding != binding {
                return Err(SearchError::CursorExpired);
            }
            page
        } else {
            let first_req = SearchRequest {
                cursor: None,
                ..request.clone()
            };
            let local = fetch(0, &first_req)?;
            let (local_gen_0, _) = current_generations();
            check_cancel(cancel)?;
            let network = fetch(1, &first_req)?;
            check_cancel(cancel)?;
            // Refresh generations after Page 1 fetches complete so a cold-start scan or
            // explicit `refresh: true` initiated by Page 1 does not immediately invalidate
            // its own cursor on Page 2. However, if `local` generation changed *during*
            // `fetch(1)` (e.g. a concurrent `/agent/v1/write` called `changed_files()`),
            // `local` is already stale relative to `local_gen_1`, so bind `local_gen_0`
            // and mark `drifted` so Page 1 won't claim completeness and Page 2 fails closed.
            let mut binding = binding;
            let (local_gen_1, net_gen_1) = current_generations();
            let local_changed_mid_page = local_gen_1 != local_gen_0;
            binding.update_generations(local_gen_0, net_gen_1);
            PageState {
                token: String::new(),
                binding,
                streams: [Stream::from_response(local), Stream::from_response(network)],
                emitted: BTreeSet::new(),
                drifted: local_changed_mid_page,
                expires: now + CURSOR_TTL,
            }
        };

        let mut output = SearchResponse {
            hits: Vec::new(),
            complete: false,
            scanning: false,
            next_cursor: None,
            backend: state.streams[0].backend,
            scopes: Vec::new(),
            retry_after_ms: None,
        };
        let mut bytes = 512;
        let mut refills_used = 0usize;
        let mut truncated_without_cursor = false;

        'merge: loop {
            check_cancel(cancel)?;
            if output.hits.len() >= limit {
                break;
            }

            // Refill any empty stream that still has a downstream cursor so head(0) vs head(1)
            // always reflects globally exact rank order.
            for idx in 0..2 {
                while state.streams[idx].hits.is_empty()
                    && state.streams[idx].next_cursor.is_some()
                    && !state.streams[idx].scanning
                {
                    if refills_used >= MAX_REFILLS_PER_PAGE {
                        state.drifted = true;
                        truncated_without_cursor = true;
                        break 'merge;
                    }
                    refills_used += 1;
                    let sub_cursor = state.streams[idx].next_cursor.take();
                    let sub_req = SearchRequest {
                        cursor: sub_cursor,
                        refresh: false,
                        limit: Some(limit),
                        ..request.clone()
                    };
                    let next = fetch(idx, &sub_req)?;
                    check_cancel(cancel)?;
                    state.streams[idx].apply_refill(next);
                }
            }

            // Discard invalid or already-emitted head hits without aborting Page 1
            // (preserving `scanning` state & background scan workers) and mark `drifted`.
            let mut pruned_head = false;
            for idx in 0..2 {
                while let Some(head) = state.streams[idx].hits.front() {
                    let key = dedup_key(head);
                    if state.emitted.contains(&key) || !valid(head) {
                        state.streams[idx].hits.pop_front();
                        state.drifted = true;
                        pruned_head = true;
                    } else {
                        break;
                    }
                }
            }
            if pruned_head {
                // Re-enter loop so a newly emptied stream can refill before we compare heads.
                continue;
            }

            let pick = match (state.streams[0].hits.front(), state.streams[1].hits.front()) {
                (Some(a), Some(b)) => {
                    if compare_hits(a, b) != Ordering::Greater {
                        Some(0)
                    } else {
                        Some(1)
                    }
                }
                (Some(_), None) => Some(0),
                (None, Some(_)) => Some(1),
                (None, None) => None,
            };

            let Some(winner) = pick else {
                break;
            };
            let candidate = state.streams[winner].hits.front().unwrap().clone();
            if !add_hit(&mut output, candidate.clone(), limit, &mut bytes) {
                break;
            }
            state.streams[winner].hits.pop_front();
            if state.emitted.len() < MAX_EMITTED_TRACKED {
                state.emitted.insert(dedup_key(&candidate));
            }
        }

        let scanning = state.streams[0].scanning || state.streams[1].scanning;
        let retry_after_ms = if scanning {
            match (
                state.streams[0].retry_after_ms,
                state.streams[1].retry_after_ms,
            ) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            }
        } else {
            None
        };

        let mut scope_map = BTreeMap::new();
        for scope in state.streams[0]
            .scopes
            .iter()
            .chain(state.streams[1].scopes.iter())
        {
            scope_map.insert(scope.root.clone(), scope.state);
        }
        output.scopes = scope_map
            .into_iter()
            .map(|(root, state)| SearchScope { root, state })
            .collect();
        output.scanning = scanning;
        output.retry_after_ms = retry_after_ms;

        let drifted = state.drifted;
        let streams_complete = state.streams[0].complete && state.streams[1].complete;
        let has_more = state.streams[0].has_more() || state.streams[1].has_more();
        if has_more && !scanning && !truncated_without_cursor {
            let token = format!("{PREFIX}{}", super::super::token::generate());
            state.token = token.clone();
            state.expires = Instant::now() + CURSOR_TTL;
            self.store_page(state);
            output.next_cursor = Some(token);
        } else if has_more {
            truncated_without_cursor = true;
        }

        output.complete = !scanning && !drifted && !truncated_without_cursor && streams_complete;

        check_cancel(cancel)?;
        Ok(output)
    }

    fn store_page(&self, state: PageState) {
        let now = Instant::now();
        let mut guard = self.inner.lock().unwrap();
        guard.retain(|page| page.expires > now);
        let principal = &state.binding.principal;
        let mut count = guard
            .iter()
            .filter(|page| &page.binding.principal == principal)
            .count();
        while count >= MAX_PAGES_PER_PRINCIPAL {
            if let Some(oldest) = guard
                .iter()
                .position(|page| &page.binding.principal == principal)
            {
                guard.remove(oldest);
                count -= 1;
            } else {
                break;
            }
        }
        while guard.len() >= MAX_PAGES {
            guard.pop_front();
        }
        guard.push_back(state);
    }
}

fn compare_hits(a: &SearchHit, b: &SearchHit) -> Ordering {
    b.modified_ms
        .cmp(&a.modified_ms)
        .then_with(|| a.root.cmp(&b.root))
        .then_with(|| a.path.cmp(&b.path))
}

fn dedup_key(hit: &SearchHit) -> (String, String) {
    #[cfg(windows)]
    {
        (hit.root.clone(), hit.path.to_lowercase())
    }
    #[cfg(not(windows))]
    {
        (hit.root.clone(), hit.path.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::search::{FileKind, MAX_RESPONSE_BYTES};
    use std::cell::Cell;

    fn hit(root: &str, path: &str, modified_ms: u64) -> SearchHit {
        SearchHit {
            root: root.into(),
            path: path.into(),
            kind: FileKind::File,
            size: 16,
            modified_ms: Some(modified_ms),
        }
    }

    fn resp(
        hits: Vec<SearchHit>,
        complete: bool,
        scanning: bool,
        next_cursor: Option<&str>,
        backend: &'static str,
        root: &str,
    ) -> SearchResponse {
        SearchResponse {
            hits,
            complete,
            scanning,
            next_cursor: next_cursor.map(str::to_owned),
            backend,
            scopes: vec![SearchScope {
                root: root.into(),
                state: if scanning { "indexing" } else { "ready" },
            }],
            retry_after_ms: scanning.then_some(1500),
        }
    }

    fn sample_roots() -> BTreeMap<String, PathBuf> {
        BTreeMap::from([
            ("local".into(), PathBuf::from("/local")),
            ("share".into(), PathBuf::from("//server/share")),
        ])
    }

    #[test]
    fn mixed_pagination_merges_ranks_refills_and_exhausts_cleanly() {
        let pages = Pages::default();
        let roots = sample_roots();
        let req1 = SearchRequest {
            name: "doc".into(),
            limit: Some(2),
            ..Default::default()
        };
        let binding = Binding::new(Some("tok-1"), &req1, &roots, 1, 1).unwrap();
        let cancel = AtomicBool::new(false);

        let local_calls = Cell::new(0usize);
        let net_calls = Cell::new(0usize);
        let mut fetch =
            |stream: usize, req: &SearchRequest| -> Result<SearchResponse, SearchError> {
                if stream == 0 {
                    local_calls.set(local_calls.get() + 1);
                    match req.cursor.as_deref() {
                        None => Ok(resp(
                            vec![hit("local", "a.txt", 500), hit("local", "c.txt", 300)],
                            true,
                            false,
                            Some("l-2"),
                            "everything",
                            "local",
                        )),
                        Some("l-2") => Ok(resp(
                            vec![hit("local", "e.txt", 100)],
                            true,
                            false,
                            None,
                            "everything",
                            "local",
                        )),
                        _ => Err(SearchError::CursorExpired),
                    }
                } else {
                    net_calls.set(net_calls.get() + 1);
                    match req.cursor.as_deref() {
                        None => Ok(resp(
                            vec![hit("share", "b.txt", 400), hit("share", "d.txt", 200)],
                            true,
                            false,
                            None,
                            "built_in",
                            "share",
                        )),
                        _ => Err(SearchError::CursorExpired),
                    }
                }
            };

        let p1 = pages
            .page(
                &req1,
                binding.clone(),
                &cancel,
                &mut fetch,
                || (1, 1),
                |_| true,
            )
            .unwrap();
        assert_eq!(p1.backend, "everything");
        assert!(p1.complete);
        assert!(!p1.scanning);
        assert_eq!(
            p1.hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
            vec!["a.txt", "b.txt"]
        );
        let c1 = p1.next_cursor.clone().expect("page 1 must emit cursor");
        assert!(c1.starts_with(PREFIX));

        // Page 2 with a different limit (normalized query signature ignores `limit`)
        let req2 = SearchRequest {
            name: "  DOC ".into(),
            limit: Some(2),
            cursor: Some(c1.clone()),
            ..Default::default()
        };
        let binding2 = Binding::new(Some("tok-1"), &req2, &roots, 1, 1).unwrap();
        let p2 = pages
            .page(
                &req2,
                binding2.clone(),
                &cancel,
                &mut fetch,
                || (1, 1),
                |_| true,
            )
            .unwrap();
        assert!(p2.complete);
        assert_eq!(
            p2.hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
            vec!["c.txt", "d.txt"]
        );
        let c2 = p2.next_cursor.clone().expect("page 2 must emit cursor");

        // Replaying single-use cursor c1 must fail with CursorExpired
        let replay = pages.page(&req2, binding2, &cancel, &mut fetch, || (1, 1), |_| true);
        assert_eq!(replay.unwrap_err(), SearchError::CursorExpired);

        // Page 3 triggers refill of local stream ("l-2") and finishes cleanly
        let req3 = SearchRequest {
            name: "doc".into(),
            limit: Some(2),
            cursor: Some(c2),
            ..Default::default()
        };
        let binding3 = Binding::new(Some("tok-1"), &req3, &roots, 1, 1).unwrap();
        let p3 = pages
            .page(&req3, binding3, &cancel, &mut fetch, || (1, 1), |_| true)
            .unwrap();
        assert!(p3.complete);
        assert!(p3.next_cursor.is_none());
        assert_eq!(
            p3.hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
            vec!["e.txt"]
        );
        assert_eq!(local_calls.get(), 2);
        assert_eq!(net_calls.get(), 1);
    }

    #[test]
    fn mixed_page_handles_drift_sticky_incomplete_generation_change_and_quota() {
        let pages = Pages::default();
        let roots = sample_roots();
        let cancel = AtomicBool::new(false);

        // 1. Page 1 filters missing hit without aborting scanning state, marks complete = false.
        let req = SearchRequest {
            limit: Some(2),
            ..Default::default()
        };
        let binding = Binding::new(Some("tok-1"), &req, &roots, 1, 1).unwrap();
        let p1 = pages
            .page(
                &req,
                binding.clone(),
                &cancel,
                |stream, _| {
                    if stream == 0 {
                        Ok(resp(
                            vec![
                                hit("local", "vanished.txt", 900),
                                hit("local", "ok.txt", 800),
                            ],
                            true,
                            false,
                            None,
                            "everything",
                            "local",
                        ))
                    } else {
                        Ok(resp(
                            vec![hit("share", "net.txt", 700)],
                            false,
                            true,
                            None,
                            "built_in",
                            "share",
                        ))
                    }
                },
                || (1, 1),
                |h| h.path != "vanished.txt",
            )
            .unwrap();
        assert!(p1.scanning);
        assert!(!p1.complete);
        assert!(p1.next_cursor.is_none());
        assert_eq!(p1.retry_after_ms, Some(1500));
        assert_eq!(
            p1.hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
            vec!["ok.txt", "net.txt"]
        );

        // 2. Sticky incomplete: page 1 of local stream is complete=false, page 2 is complete=true
        //    -> merged page 2 must remain complete=false.
        let p1_inc = pages
            .page(
                &req,
                binding.clone(),
                &cancel,
                |stream, sub| {
                    if stream == 0 {
                        match sub.cursor.as_deref() {
                            None => Ok(resp(
                                vec![hit("local", "a.txt", 500), hit("local", "b.txt", 400)],
                                false,
                                false,
                                Some("l-2"),
                                "built_in",
                                "local",
                            )),
                            Some("l-2") => Ok(resp(
                                vec![hit("local", "d.txt", 200)],
                                true,
                                false,
                                None,
                                "built_in",
                                "local",
                            )),
                            _ => Err(SearchError::CursorExpired),
                        }
                    } else {
                        Ok(resp(
                            vec![hit("share", "c.txt", 300)],
                            true,
                            false,
                            None,
                            "built_in",
                            "share",
                        ))
                    }
                },
                || (1, 1),
                |_| true,
            )
            .unwrap();
        assert!(!p1_inc.complete);
        let cursor = p1_inc.next_cursor.unwrap();

        // Page 2 with matching binding refills l-2 (complete=true) but stays complete=false
        let p2_inc = pages
            .page(
                &SearchRequest {
                    cursor: Some(cursor),
                    limit: Some(2),
                    ..Default::default()
                },
                binding.clone(),
                &cancel,
                |stream, sub| {
                    if stream == 0 && sub.cursor.as_deref() == Some("l-2") {
                        Ok(resp(
                            vec![hit("local", "d.txt", 200)],
                            true,
                            false,
                            None,
                            "built_in",
                            "local",
                        ))
                    } else {
                        unreachable!()
                    }
                },
                || (1, 1),
                |_| true,
            )
            .unwrap();
        assert!(!p2_inc.complete);
        assert!(p2_inc.next_cursor.is_none());
        assert_eq!(
            p2_inc
                .hits
                .iter()
                .map(|h| h.path.as_str())
                .collect::<Vec<_>>(),
            vec!["c.txt", "d.txt"]
        );

        // Generation change must expire an active cursor
        let p1_gen = pages
            .page(
                &req,
                binding.clone(),
                &cancel,
                |stream, _| {
                    if stream == 0 {
                        Ok(resp(
                            vec![hit("local", "a.txt", 500), hit("local", "b.txt", 400)],
                            true,
                            false,
                            Some("l-2"),
                            "built_in",
                            "local",
                        ))
                    } else {
                        Ok(resp(
                            vec![hit("share", "c.txt", 300)],
                            true,
                            false,
                            None,
                            "built_in",
                            "share",
                        ))
                    }
                },
                || (1, 1),
                |_| true,
            )
            .unwrap();
        let bumped_binding = Binding::new(Some("tok-1"), &req, &roots, 2, 1).unwrap();
        let req_next = SearchRequest {
            cursor: p1_gen.next_cursor,
            limit: Some(2),
            ..Default::default()
        };
        assert_eq!(
            pages
                .page(
                    &req_next,
                    bumped_binding,
                    &cancel,
                    |_, _| unreachable!(),
                    || (2, 1),
                    |_| true
                )
                .unwrap_err(),
            SearchError::CursorExpired
        );

        // 3. Per-principal quota keeps other principals' cursors intact.
        let b_other = Binding::new(Some("tok-other"), &req, &roots, 1, 1).unwrap();
        let other_cursor = pages
            .page(
                &req,
                b_other.clone(),
                &cancel,
                |stream, _| {
                    if stream == 0 {
                        Ok(resp(
                            vec![
                                hit("local", "1.txt", 500),
                                hit("local", "2.txt", 400),
                                hit("local", "3.txt", 300),
                            ],
                            true,
                            false,
                            None,
                            "built_in",
                            "local",
                        ))
                    } else {
                        Ok(resp(vec![], true, false, None, "built_in", "share"))
                    }
                },
                || (1, 1),
                |_| true,
            )
            .unwrap()
            .next_cursor
            .unwrap();

        for _ in 0..8 {
            let _ = pages
                .page(
                    &req,
                    binding.clone(),
                    &cancel,
                    |stream, _| {
                        if stream == 0 {
                            Ok(resp(
                                vec![
                                    hit("local", "1.txt", 500),
                                    hit("local", "2.txt", 400),
                                    hit("local", "3.txt", 300),
                                ],
                                true,
                                false,
                                None,
                                "built_in",
                                "local",
                            ))
                        } else {
                            Ok(resp(vec![], true, false, None, "built_in", "share"))
                        }
                    },
                    || (1, 1),
                    |_| true,
                )
                .unwrap();
        }
        // tok-other's cursor must NOT have been evicted by tok-1 spamming pages
        let other_p2 = pages
            .page(
                &SearchRequest {
                    cursor: Some(other_cursor),
                    limit: Some(2),
                    ..Default::default()
                },
                b_other,
                &cancel,
                |_, _| unreachable!(),
                || (1, 1),
                |_| true,
            )
            .unwrap();
        assert_eq!(other_p2.hits.len(), 1);
        assert_eq!(other_p2.hits[0].path, "3.txt");
    }

    #[test]
    fn mixed_page_rejects_cursor_with_refresh_and_enforces_response_byte_budget() {
        let pages = Pages::default();
        let roots = sample_roots();
        let cancel = AtomicBool::new(false);
        let bad_req = SearchRequest {
            cursor: Some("mx-abc".into()),
            refresh: true,
            ..Default::default()
        };
        assert_eq!(
            Binding::new(None, &bad_req, &roots, 1, 1).unwrap_err(),
            SearchError::Invalid
        );

        // Enforce 48 KiB response budget even when limit is 100
        let req = SearchRequest {
            limit: Some(100),
            ..Default::default()
        };
        let binding = Binding::new(None, &req, &roots, 1, 1).unwrap();
        let big_hits: Vec<SearchHit> = (0..40)
            .map(|i| {
                hit(
                    "local",
                    &format!("{:02}-{}", i, "x".repeat(2000)),
                    1000 - i as u64,
                )
            })
            .collect();
        let p1 = pages
            .page(
                &req,
                binding.clone(),
                &cancel,
                |stream, _| {
                    if stream == 0 {
                        Ok(resp(
                            big_hits.clone(),
                            true,
                            false,
                            None,
                            "built_in",
                            "local",
                        ))
                    } else {
                        Ok(resp(vec![], true, false, None, "built_in", "share"))
                    }
                },
                || (1, 1),
                |_| true,
            )
            .unwrap();
        assert!(p1.hits.len() < 40);
        assert!(p1.next_cursor.is_some());
        let encoded_len = serde_json::to_vec(&p1.hits).unwrap().len();
        assert!(encoded_len <= MAX_RESPONSE_BYTES);
    }

    #[test]
    fn cold_start_and_refresh_generation_bump_during_page1_does_not_break_page2() {
        let pages = Pages::default();
        let roots = sample_roots();
        let cancel = AtomicBool::new(false);
        let local_gen = Cell::new(0u64);
        let net_gen = Cell::new(0u64);

        let req1 = SearchRequest {
            refresh: true,
            limit: Some(1),
            ..Default::default()
        };
        let binding1 =
            Binding::new(Some("tok-1"), &req1, &roots, local_gen.get(), net_gen.get()).unwrap();
        let p1 = pages
            .page(
                &req1,
                binding1,
                &cancel,
                |stream, _| {
                    if stream == 0 {
                        local_gen.set(local_gen.get() + 1);
                        Ok(resp(
                            vec![hit("local", "a.txt", 500)],
                            true,
                            false,
                            None,
                            "built_in",
                            "local",
                        ))
                    } else {
                        net_gen.set(net_gen.get() + 1);
                        Ok(resp(
                            vec![hit("share", "b.txt", 400)],
                            true,
                            false,
                            None,
                            "built_in",
                            "share",
                        ))
                    }
                },
                || (local_gen.get(), net_gen.get()),
                |_| true,
            )
            .unwrap();
        assert_eq!(p1.hits[0].path, "a.txt");
        let cursor = p1.next_cursor.expect("page 1 must return cursor");

        let req2 = SearchRequest {
            cursor: Some(cursor),
            limit: Some(1),
            ..Default::default()
        };
        let binding2 =
            Binding::new(Some("tok-1"), &req2, &roots, local_gen.get(), net_gen.get()).unwrap();
        let p2 = pages
            .page(
                &req2,
                binding2,
                &cancel,
                |_, _| unreachable!(),
                || (local_gen.get(), net_gen.get()),
                |_| true,
            )
            .unwrap();
        assert_eq!(p2.hits[0].path, "b.txt");
        assert!(p2.next_cursor.is_none());
        assert!(p2.complete);
    }

    #[test]
    fn concurrent_local_generation_bump_during_page1_invalidates_page2() {
        let pages = Pages::default();
        let cancel = AtomicBool::new(false);
        let roots = sample_roots();
        let local_gen = Cell::new(10u64);
        let net_gen = Cell::new(20u64);

        let req1 = SearchRequest {
            limit: Some(1),
            ..Default::default()
        };
        let binding1 =
            Binding::new(Some("tok-1"), &req1, &roots, local_gen.get(), net_gen.get()).unwrap();
        let p1 = pages
            .page(
                &req1,
                binding1,
                &cancel,
                |stream, _| {
                    if stream == 0 {
                        Ok(resp(
                            vec![hit("local", "a.txt", 500)],
                            true,
                            false,
                            None,
                            "built_in",
                            "local",
                        ))
                    } else {
                        // Simulate a concurrent `/agent/v1/write` calling `changed_files()`
                        // while stream 1 (SMB) is still running.
                        local_gen.set(local_gen.get() + 1);
                        Ok(resp(
                            vec![hit("share", "b.txt", 400)],
                            true,
                            false,
                            None,
                            "built_in",
                            "share",
                        ))
                    }
                },
                || (local_gen.get(), net_gen.get()),
                |_| true,
            )
            .unwrap();
        assert!(
            !p1.complete,
            "page 1 must not claim complete after mid-page local write"
        );
        if let Some(cursor) = p1.next_cursor {
            let req2 = SearchRequest {
                cursor: Some(cursor),
                limit: Some(1),
                ..Default::default()
            };
            let binding2 =
                Binding::new(Some("tok-1"), &req2, &roots, local_gen.get(), net_gen.get()).unwrap();
            let err = pages
                .page(
                    &req2,
                    binding2,
                    &cancel,
                    |_, _| unreachable!(),
                    || (local_gen.get(), net_gen.get()),
                    |_| true,
                )
                .unwrap_err();
            assert!(matches!(err, SearchError::CursorExpired));
        }
    }

    #[test]
    fn refill_cap_exhaustion_stops_without_emitting_out_of_order_other_stream() {
        let pages = Pages::default();
        let cancel = AtomicBool::new(false);
        let roots = sample_roots();
        let req = SearchRequest {
            limit: Some(5),
            ..Default::default()
        };
        let binding = Binding::new(Some("tok-1"), &req, &roots, 1, 1).unwrap();
        let refills = Cell::new(0usize);
        let out = pages
            .page(
                &req,
                binding,
                &cancel,
                |stream, sub_req| {
                    if stream == 0 {
                        let step = refills.get();
                        refills.set(step + 1);
                        // Always return empty + next_cursor so stream 0 exhausts MAX_REFILLS_PER_PAGE.
                        Ok(resp(
                            vec![],
                            true,
                            false,
                            Some(&format!("c-{step}")),
                            "built_in",
                            "local",
                        ))
                    } else if sub_req.cursor.is_none() {
                        Ok(resp(
                            vec![hit("share", "low-rank.txt", 100)],
                            true,
                            false,
                            None,
                            "built_in",
                            "share",
                        ))
                    } else {
                        unreachable!()
                    }
                },
                || (1, 1),
                |_| true,
            )
            .unwrap();
        assert!(
            out.hits.is_empty(),
            "must not emit lower-ranked stream 1 hits once stream 0 refill cap is exhausted"
        );
        assert!(out.next_cursor.is_none());
        assert!(!out.complete);
    }
}
