//! 跨平台命令执行沙箱抽象：
//! - Windows: Restricted Token (WRITE_RESTRICTED) + 工作区合成 SID ACL + Job Object
//! - Linux: Bubblewrap (`bwrap`) 优先 + Landlock LSM 内核写受限自动回退；均不可用时严格 fail-closed
//! - macOS: Seatbelt (`/usr/bin/sandbox-exec`) 动态配置，不可用时严格 fail-closed
//!
//! 任何平台的沙箱初始化失败都直接返回错误，绝不静默降级为无隔离裸跑。

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use serde::Serialize;

use super::exec_policy::ExecMode;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(unix)]
mod unix_process;
#[cfg(windows)]
mod windows;

pub(crate) const DEFAULT_EXEC_MAX_PROCESSES: u32 = 256;

pub(crate) fn default_exec_memory_bytes() -> u64 {
    #[cfg(windows)]
    {
        windows::default_exec_memory_bytes()
    }
    #[cfg(not(windows))]
    {
        4 * 1024 * 1024 * 1024
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct JobLimits {
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) memory_bytes: Option<u64>,
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) max_processes: Option<u32>,
}

/// 当前平台实际采用的写受限沙箱后端。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxBackend {
    WindowsRestrictedToken,
    LinuxBubblewrap,
    LinuxLandlock,
    MacosSeatbelt,
    Unsupported,
}

/// 跨平台统一命令描述（由 `exec_runtime` 构造，交给平台后端安全翻译并拉起）。
#[derive(Clone, Debug)]
pub(crate) enum ExecCommand {
    Direct { program: String, args: Vec<String> },
    Shell { mode: ExecMode, script: String },
}

/// 跨平台统一执行规格。
#[derive(Clone, Debug)]
pub(crate) struct ExecSpec {
    pub(crate) command: ExecCommand,
    pub(crate) cwd: PathBuf,
    pub(crate) temp_dir: PathBuf,
    pub(crate) sandboxed: bool,
    pub(crate) write_workspace: bool,
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) limits: JobLimits,
    /// MuseLink 自身数据目录（如 `~/.muse-bridge`），Linux/macOS 沙箱会对其进行额外隔离遮蔽。
    #[cfg_attr(windows, allow(dead_code))]
    pub(crate) muse_home: Option<PathBuf>,
}

/// 当前平台是否已开放受控命令执行能力。
pub(crate) const fn platform_exec_supported() -> bool {
    cfg!(any(windows, target_os = "linux", target_os = "macos"))
}

#[cfg(test)]
thread_local! {
    pub(crate) static TEST_BACKEND: std::cell::Cell<Option<SandboxBackend>> = const { std::cell::Cell::new(None) };
}

/// Keep the Linux backend and its verified executable/ABI together. A concurrent
/// retry must not replace the result between this command's probe and launch.
#[derive(Clone, Debug)]
pub(crate) struct SandboxProbe {
    pub(crate) backend: SandboxBackend,
    #[cfg(target_os = "linux")]
    linux: linux::LinuxProbe,
}

pub(crate) fn probe_sandbox() -> SandboxProbe {
    #[cfg(test)]
    let test_override = TEST_BACKEND.get();
    #[cfg(not(test))]
    let test_override: Option<SandboxBackend> = None;
    probe_sandbox_with_override(test_override)
}

pub(crate) fn probe_sandbox_with_override(test_override: Option<SandboxBackend>) -> SandboxProbe {
    #[cfg(target_os = "linux")]
    let linux = linux::probe();
    #[cfg(target_os = "linux")]
    let backend = linux::detect_backend(&linux);
    #[cfg(windows)]
    let backend = if windows::token_available() {
        SandboxBackend::WindowsRestrictedToken
    } else {
        SandboxBackend::Unsupported
    };
    #[cfg(target_os = "macos")]
    let backend = macos::detect_backend();
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    let backend = SandboxBackend::Unsupported;
    let backend = test_override.unwrap_or(backend);
    SandboxProbe {
        backend,
        #[cfg(target_os = "linux")]
        linux,
    }
}

/// 平台子进程句柄抽象：统一提供管道接管、非阻塞/超时等待和整棵进程树清理。
pub(crate) struct SpawnedProcess {
    #[cfg(windows)]
    inner: windows::WindowsProcess,
    #[cfg(unix)]
    inner: unix_process::UnixProcess,
}

impl SpawnedProcess {
    pub(crate) fn take_pipes(&mut self) -> Option<(File, File)> {
        self.inner.take_pipes()
    }

    pub(crate) fn wait_timeout(&self, timeout_ms: u32) -> io::Result<Option<i32>> {
        self.inner.wait_timeout(timeout_ms)
    }

    pub(crate) fn terminate(&self) {
        self.inner.terminate();
    }
}

#[derive(Debug)]
struct BackendLaunchError(io::Error);

impl std::fmt::Display for BackendLaunchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

impl std::error::Error for BackendLaunchError {}

pub(super) fn backend_error(error: io::Error) -> io::Error {
    if error.kind() == io::ErrorKind::Interrupted {
        return error;
    }
    io::Error::new(error.kind(), BackendLaunchError(error))
}

#[cfg(unix)]
fn wrapper_executable(wrapper: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let Ok(c_path) = CString::new(wrapper.as_os_str().as_bytes()) else {
        return false;
    };
    let is_file = wrapper.metadata().is_ok_and(|meta| meta.is_file());
    // Use effective access check (access X_OK) rather than mode & 0o111 so
    // root-only 0700 wrappers are correctly detected as unavailable.
    is_file && unsafe { libc::access(c_path.as_ptr(), libc::X_OK) == 0 }
}

// A sandbox wrapper can fail for request or resource reasons unrelated to the
// sandbox backend (vanished cwd, E2BIG, EMFILE, ENOMEM). Only recheck when the
// wrapper itself is missing, non-executable, or corrupt.
#[cfg(unix)]
pub(super) fn wrapper_error(error: io::Error, wrapper: &Path) -> io::Error {
    let unavailable = match error.raw_os_error() {
        Some(libc::ENOEXEC) => true,
        Some(libc::ENOENT | libc::EACCES | libc::EPERM) => !wrapper_executable(wrapper),
        _ => false,
    };
    if unavailable {
        backend_error(error)
    } else {
        error
    }
}

pub(super) fn needs_recheck(error: &io::Error) -> bool {
    error
        .get_ref()
        .is_some_and(|inner| inner.is::<BackendLaunchError>())
}

/// 按当前平台启动受控命令，返回统一进程句柄与供审计记录使用的展示命令串。
pub(crate) fn spawn_exec(
    probe: &SandboxProbe,
    spec: &ExecSpec,
    cancel: Option<&AtomicBool>,
) -> io::Result<(SpawnedProcess, String)> {
    if probe.backend == SandboxBackend::Unsupported {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "sandbox unavailable",
        ));
    }
    #[cfg(windows)]
    {
        let (inner, display_cmd) = windows::spawn_exec(spec, cancel)?;
        Ok((SpawnedProcess { inner }, display_cmd))
    }
    #[cfg(target_os = "linux")]
    {
        let (inner, display_cmd) = linux::spawn_exec(&probe.linux, spec, cancel)?;
        Ok((SpawnedProcess { inner }, display_cmd))
    }
    #[cfg(target_os = "macos")]
    {
        let (inner, display_cmd) = macos::spawn_exec(spec, cancel)?;
        Ok((SpawnedProcess { inner }, display_cmd))
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = (spec, cancel);
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "sandboxed execution is not supported on this platform",
        ))
    }
}

/// 跨平台清洗子进程环境变量：
/// - 剔除 MuseLink 内部变量与所有疑似凭证/密钥变量；
/// - 将临时目录变量指向隔离的 `temp_dir`。
pub(crate) fn clean_env_pairs<I>(vars_iter: I, temp_dir: &Path) -> Vec<(OsString, OsString)>
where
    I: IntoIterator<Item = (OsString, OsString)>,
{
    let mut vars: BTreeMap<String, (OsString, OsString)> = BTreeMap::new();
    for (k, v) in vars_iter {
        let upper = k.to_string_lossy().to_ascii_uppercase();
        if upper.starts_with("MUSE_CONNECTOR_")
            || upper.starts_with("MUSE_LINK_")
            || upper.contains("AGENT_TOKEN")
            || super::env_scrub::is_sensitive_env_name(&upper)
        {
            continue;
        }
        vars.insert(upper, (k, v));
    }
    let clean_tmp = OsString::from(strip_verbatim_path(temp_dir));
    vars.insert("TEMP".into(), (OsString::from("TEMP"), clean_tmp.clone()));
    vars.insert("TMP".into(), (OsString::from("TMP"), clean_tmp.clone()));
    #[cfg(unix)]
    {
        vars.insert("TMPDIR".into(), (OsString::from("TMPDIR"), clean_tmp));
    }
    vars.into_values().collect()
}

pub(crate) fn strip_verbatim_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_owned()
}

/// 收集 Linux 沙箱需额外保护的敏感目录（仅返回实际存在且安全可遮蔽的路径）。
#[cfg(target_os = "linux")]
pub(crate) fn collect_unix_sensitive_dirs(muse_home: Option<&Path>, cwd: &Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(home) = muse_home {
        candidates.push(home.to_path_buf());
    }
    if let Some(user_home) = dirs::home_dir() {
        for rel in [
            ".muse-bridge",
            ".ssh",
            ".gnupg",
            ".aws",
            ".kube",
            ".docker",
            ".azure",
            ".config/gcloud",
            ".config/gh",
        ] {
            candidates.push(user_home.join(rel));
        }
    }
    let canonical_cwd = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let mut unique = Vec::new();
    for path in candidates {
        let Ok(real) = std::fs::canonicalize(&path) else {
            continue;
        };
        if !real.is_dir() {
            continue;
        }
        // 如果用户明确在某个敏感目录（如手动单次确认的目录）内运行，绝不把工作区或工作区祖先遮蔽掉
        if canonical_cwd.starts_with(&real) || real.starts_with(&canonical_cwd) {
            continue;
        }
        if !unique.contains(&real) {
            unique.push(real);
        }
    }
    unique
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unavailable_probe_blocks_even_explicit_unsandboxed_launches() {
        let mut probe = probe_sandbox();
        probe.backend = SandboxBackend::Unsupported;
        for sandboxed in [true, false] {
            let spec = ExecSpec {
                command: ExecCommand::Direct {
                    program: "nonexistent-qa-tool".into(),
                    args: vec![],
                },
                cwd: PathBuf::new(),
                temp_dir: PathBuf::new(),
                sandboxed,
                write_workspace: false,
                limits: JobLimits::default(),
                muse_home: None,
            };
            let err = spawn_exec(&probe, &spec, None).err().unwrap();
            assert_eq!(err.kind(), io::ErrorKind::Unsupported);
        }
    }

    #[test]
    fn clean_env_pairs_strips_internal_and_credential_vars_cross_platform() {
        let pairs = clean_env_pairs(
            [
                (OsString::from("PATH"), OsString::from("/usr/bin:/bin")),
                (
                    OsString::from("MUSE_CONNECTOR_INTERNAL"),
                    OsString::from("1"),
                ),
                (OsString::from("MUSE_LINK_HOME"), OsString::from("x")),
                (OsString::from("CUSTOM_AGENT_TOKEN"), OsString::from("tok")),
                (OsString::from("GITHUB_TOKEN"), OsString::from("ghp_dummy")),
                (OsString::from("OpenAI_Api_Key"), OsString::from("sk-dummy")),
                (
                    OsString::from("AWS_SECRET_ACCESS_KEY"),
                    OsString::from("secret"),
                ),
                (OsString::from("NODE_ENV"), OsString::from("test")),
            ],
            Path::new("/tmp/muse-isolated-tmp"),
        );

        let map: BTreeMap<String, String> = pairs
            .into_iter()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.to_string_lossy().into_owned(),
                )
            })
            .collect();

        assert_eq!(map.get("PATH").map(String::as_str), Some("/usr/bin:/bin"));
        assert_eq!(map.get("NODE_ENV").map(String::as_str), Some("test"));
        assert_eq!(
            map.get("TEMP").map(String::as_str),
            Some("/tmp/muse-isolated-tmp")
        );
        assert_eq!(
            map.get("TMP").map(String::as_str),
            Some("/tmp/muse-isolated-tmp")
        );
        #[cfg(unix)]
        assert_eq!(
            map.get("TMPDIR").map(String::as_str),
            Some("/tmp/muse-isolated-tmp")
        );
        for forbidden in [
            "MUSE_CONNECTOR_INTERNAL",
            "MUSE_LINK_HOME",
            "CUSTOM_AGENT_TOKEN",
            "GITHUB_TOKEN",
            "OpenAI_Api_Key",
            "AWS_SECRET_ACCESS_KEY",
        ] {
            assert!(
                !map.contains_key(forbidden),
                "clean_env_pairs must strip {forbidden}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_wrapper_error_distinguishes_missing_or_corrupt_wrapper_from_request_errors() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "muse-sandbox-wrapper-{}",
            super::super::token::generate()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let exec_wrapper = dir.join("ok-wrapper");
        let non_exec_wrapper = dir.join("no-exec-wrapper");
        let missing_wrapper = dir.join("missing-wrapper");
        std::fs::write(&exec_wrapper, "#!/bin/sh\n").unwrap();
        std::fs::write(&non_exec_wrapper, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&exec_wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&non_exec_wrapper, std::fs::Permissions::from_mode(0o644))
            .unwrap();

        assert!(wrapper_executable(&exec_wrapper));
        assert!(!wrapper_executable(&non_exec_wrapper));
        assert!(!wrapper_executable(&missing_wrapper));

        // Corrupt wrapper (ENOEXEC), missing wrapper (ENOENT), and non-executable wrapper (EACCES)
        // must trigger backend recheck.
        assert!(needs_recheck(&wrapper_error(
            io::Error::from_raw_os_error(libc::ENOEXEC),
            &exec_wrapper
        )));
        assert!(needs_recheck(&wrapper_error(
            io::Error::from_raw_os_error(libc::ENOENT),
            &missing_wrapper
        )));
        assert!(needs_recheck(&wrapper_error(
            io::Error::from_raw_os_error(libc::EACCES),
            &non_exec_wrapper
        )));

        // Healthy executable wrapper failing with ENOENT (e.g. vanished cwd) or ENOMEM must NOT
        // falsely mark the sandbox backend unavailable.
        assert!(!needs_recheck(&wrapper_error(
            io::Error::from_raw_os_error(libc::ENOENT),
            &exec_wrapper
        )));
        assert!(!needs_recheck(&wrapper_error(
            io::Error::from_raw_os_error(libc::ENOMEM),
            &exec_wrapper
        )));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
