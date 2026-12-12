//! Linux 写受限执行沙箱：
//! - 优先使用 Bubblewrap (`bwrap`)：只读根文件系统 + 仅工作区/临时目录可写 + PID 隔离 + `--die-with-parent`
//!   + `.git/hooks` 只读锁 + `~/.muse-bridge` 等敏感目录 `--tmpfs` 遮蔽；
//! - 当系统未安装 `bwrap` 或非特权 userns 受限（如 Ubuntu 24.04 AppArmor）时，自动回退至
//!   Linux 原生 Landlock LSM（Kernel >= 5.13，零外部二进制依赖）强制内核级写受限；
//! - 两者均不可用时严格 fail-closed 报错拒绝执行，绝不静默降级为无隔离裸跑。

#![cfg(target_os = "linux")]

use std::ffi::{CString, OsString};
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use super::unix_process::{
    UnixProcess, is_executable_file, probe_command_with_timeout, resolve_unix_command,
    resolve_unix_program, spawn_unix_command, spawn_unsandboxed_unix,
};
use super::{ExecSpec, SandboxBackend, collect_unix_sensitive_dirs};

/// 单次探测结果：若 `bwrap` 探针通过则记录路径，否则记录 Landlock ABI 版本（如有）。
#[derive(Clone, Debug)]
pub(super) struct LinuxProbe {
    bwrap_path: Option<PathBuf>,
    landlock_abi: Option<u32>,
}

#[cfg(test)]
#[derive(Clone, Copy, Debug)]
enum LinuxBackendOverride {
    ForceBwrap,
    ForceLandlock,
}

pub(super) fn probe() -> LinuxProbe {
    LinuxProbe {
        bwrap_path: find_working_bwrap(),
        landlock_abi: detect_landlock_abi(),
    }
}

pub(super) fn detect_backend(p: &LinuxProbe) -> SandboxBackend {
    if p.bwrap_path.is_some() {
        SandboxBackend::LinuxBubblewrap
    } else if p.landlock_abi.is_some() {
        SandboxBackend::LinuxLandlock
    } else {
        SandboxBackend::Unsupported
    }
}

fn find_bwrap_binary() -> Option<PathBuf> {
    for candidate in ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"] {
        let path = Path::new(candidate);
        if is_executable_file(path) {
            return Some(path.to_path_buf());
        }
    }
    resolve_unix_program("bwrap")
}

fn find_working_bwrap() -> Option<PathBuf> {
    let bwrap = find_bwrap_binary()?;
    let probe_bin = ["/bin/true", "/usr/bin/true"]
        .into_iter()
        .find(|p| is_executable_file(Path::new(p)))?;
    let mut cmd = Command::new(&bwrap);
    cmd.args([
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--unshare-pid",
        "--die-with-parent",
        "--new-session",
        "--",
        probe_bin,
    ]);
    probe_command_with_timeout(cmd, Duration::from_secs(5)).then_some(bwrap)
}

pub(super) fn spawn_exec(
    p: &LinuxProbe,
    spec: &ExecSpec,
    cancel: Option<&AtomicBool>,
) -> io::Result<(UnixProcess, String)> {
    if !spec.sandboxed {
        return spawn_unsandboxed_unix(spec, cancel);
    }
    if let Some(bwrap) = &p.bwrap_path {
        return spawn_with_bwrap(bwrap, spec, cancel);
    }
    if let Some(abi) = p.landlock_abi {
        return spawn_with_landlock(abi, spec, cancel);
    }
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "Linux sandbox unavailable: install bubblewrap (bwrap) with user namespaces enabled or run on Linux kernel >= 5.13 with Landlock LSM enabled",
    ))
}

#[cfg(test)]
fn spawn_exec_with_override(
    spec: &ExecSpec,
    cancel: Option<&AtomicBool>,
    mode: LinuxBackendOverride,
) -> io::Result<(UnixProcess, String)> {
    if !spec.sandboxed {
        return spawn_unsandboxed_unix(spec, cancel);
    }
    let p = probe();
    match mode {
        LinuxBackendOverride::ForceBwrap => {
            let bwrap = p.bwrap_path.as_ref().ok_or_else(|| {
                io::Error::new(io::ErrorKind::Unsupported, "bwrap unavailable in test host")
            })?;
            spawn_with_bwrap(bwrap, spec, cancel)
        }
        LinuxBackendOverride::ForceLandlock => {
            let abi = p.landlock_abi.ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::Unsupported,
                    "Landlock LSM unavailable in test host",
                )
            })?;
            spawn_with_landlock(abi, spec, cancel)
        }
    }
}

fn spawn_with_bwrap(
    bwrap: &Path,
    spec: &ExecSpec,
    cancel: Option<&AtomicBool>,
) -> io::Result<(UnixProcess, String)> {
    std::fs::create_dir_all(&spec.temp_dir)?;
    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        return Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled"));
    }

    let (program, prog_args, display_cmd) = resolve_unix_command(&spec.command)?;
    let canonical_cwd = std::fs::canonicalize(&spec.cwd)?;
    let canonical_tmp = std::fs::canonicalize(&spec.temp_dir)?;

    let mut bwrap_args: Vec<OsString> = Vec::with_capacity(48);
    let push_pair = |vec: &mut Vec<OsString>, flag: &str, a: &Path, b: &Path| {
        vec.push(OsString::from(flag));
        vec.push(a.as_os_str().to_os_string());
        vec.push(b.as_os_str().to_os_string());
    };

    // 1) 整个根文件系统以只读方式挂载；隔离 /dev、/proc、/tmp 与 PID 命名空间
    bwrap_args.extend([
        OsString::from("--ro-bind"),
        OsString::from("/"),
        OsString::from("/"),
        OsString::from("--dev"),
        OsString::from("/dev"),
        OsString::from("--proc"),
        OsString::from("/proc"),
        OsString::from("--tmpfs"),
        OsString::from("/tmp"),
        OsString::from("--unshare-pid"),
        OsString::from("--die-with-parent"),
        OsString::from("--new-session"),
    ]);

    // 2) 用空 tmpfs 遮蔽 MuseLink 自身数据目录与常见敏感凭证目录（防读也防写）
    //    注意：必须在挂载 job_temp 之前执行，若 job_temp 位于 ~/.muse-bridge/exec-tmp 下，
    //    后续 --bind job_temp 只暴露单个空临时子目录，其余凭证文件全部不可见。
    for sensitive in collect_unix_sensitive_dirs(spec.muse_home.as_deref(), &canonical_cwd) {
        bwrap_args.push(OsString::from("--tmpfs"));
        bwrap_args.push(sensitive.as_os_str().to_os_string());
    }

    // 3) 仅授予单任务临时目录可写权限
    push_pair(&mut bwrap_args, "--bind", &canonical_tmp, &canonical_tmp);

    // 4) 写模式开放当前工作区写权限（并锁定 .git/hooks 只读）；
    //    只读快路径显式以 --ro-bind 挂载当前工作区（即便工作区位于 /tmp 等被 tmpfs 隔离的路径下，
    //    也确保 --chdir 与只读访问始终成功，且保持内核级只读）。
    if spec.write_workspace {
        push_pair(&mut bwrap_args, "--bind", &canonical_cwd, &canonical_cwd);
        let git_hooks = canonical_cwd.join(".git").join("hooks");
        if let Ok(meta) = std::fs::symlink_metadata(&git_hooks)
            && meta.is_dir()
            && !meta.file_type().is_symlink()
        {
            push_pair(&mut bwrap_args, "--ro-bind", &git_hooks, &git_hooks);
        }
    } else {
        push_pair(&mut bwrap_args, "--ro-bind", &canonical_cwd, &canonical_cwd);
    }

    bwrap_args.push(OsString::from("--chdir"));
    bwrap_args.push(canonical_cwd.as_os_str().to_os_string());
    bwrap_args.push(OsString::from("--"));
    bwrap_args.push(program.as_os_str().to_os_string());
    bwrap_args.extend(prog_args);

    let proc = spawn_unix_command::<fn() -> io::Result<()>>(bwrap, &bwrap_args, spec, cancel, None)
        .map_err(|error| super::wrapper_error(error, bwrap))?;
    Ok((proc, display_cmd))
}

// ============================================================================
// Linux 原生 Landlock LSM（Kernel >= 5.13）零依赖内核写受限回退层
// ============================================================================

const LANDLOCK_CREATE_RULESET_VERSION: u32 = 1 << 0;
const LANDLOCK_RULE_PATH_BENEATH: u32 = 1;

const LANDLOCK_ACCESS_FS_WRITE_FILE: u64 = 1 << 1;
const LANDLOCK_ACCESS_FS_REMOVE_DIR: u64 = 1 << 4;
const LANDLOCK_ACCESS_FS_REMOVE_FILE: u64 = 1 << 5;
const LANDLOCK_ACCESS_FS_MAKE_CHAR: u64 = 1 << 6;
const LANDLOCK_ACCESS_FS_MAKE_DIR: u64 = 1 << 7;
const LANDLOCK_ACCESS_FS_MAKE_REG: u64 = 1 << 8;
const LANDLOCK_ACCESS_FS_MAKE_SOCK: u64 = 1 << 9;
const LANDLOCK_ACCESS_FS_MAKE_FIFO: u64 = 1 << 10;
const LANDLOCK_ACCESS_FS_MAKE_BLOCK: u64 = 1 << 11;
const LANDLOCK_ACCESS_FS_MAKE_SYM: u64 = 1 << 12;
const LANDLOCK_ACCESS_FS_REFER: u64 = 1 << 13; // ABI >= 2
const LANDLOCK_ACCESS_FS_TRUNCATE: u64 = 1 << 14; // ABI >= 3

#[repr(C)]
struct LandlockRulesetAttr {
    handled_access_fs: u64,
}

#[repr(C, packed)]
struct LandlockPathBeneathAttr {
    allowed_access: u64,
    parent_fd: i32,
}

fn landlock_write_mask(abi: u32) -> u64 {
    let mut mask = LANDLOCK_ACCESS_FS_WRITE_FILE
        | LANDLOCK_ACCESS_FS_REMOVE_DIR
        | LANDLOCK_ACCESS_FS_REMOVE_FILE
        | LANDLOCK_ACCESS_FS_MAKE_CHAR
        | LANDLOCK_ACCESS_FS_MAKE_DIR
        | LANDLOCK_ACCESS_FS_MAKE_REG
        | LANDLOCK_ACCESS_FS_MAKE_SOCK
        | LANDLOCK_ACCESS_FS_MAKE_FIFO
        | LANDLOCK_ACCESS_FS_MAKE_BLOCK
        | LANDLOCK_ACCESS_FS_MAKE_SYM;
    if abi >= 2 {
        mask |= LANDLOCK_ACCESS_FS_REFER;
    }
    if abi >= 3 {
        mask |= LANDLOCK_ACCESS_FS_TRUNCATE;
    }
    mask
}

fn detect_landlock_abi() -> Option<u32> {
    // SAFETY: flags = LANDLOCK_CREATE_RULESET_VERSION 时内核忽略 attr/size，返回支持的最高 ABI 版本号。
    let abi = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<LandlockRulesetAttr>(),
            0usize,
            LANDLOCK_CREATE_RULESET_VERSION,
        )
    };
    if abi >= 1 {
        u32::try_from(abi).ok()
    } else {
        None
    }
}

fn spawn_with_landlock(
    abi: u32,
    spec: &ExecSpec,
    cancel: Option<&AtomicBool>,
) -> io::Result<(UnixProcess, String)> {
    std::fs::create_dir_all(&spec.temp_dir)?;
    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        return Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled"));
    }

    let (program, prog_args, display_cmd) = resolve_unix_command(&spec.command)?;
    let canonical_cwd = std::fs::canonicalize(&spec.cwd)?;
    let canonical_tmp = std::fs::canonicalize(&spec.temp_dir)?;

    let write_mask = landlock_write_mask(abi);
    let mut writable_dirs: Vec<CString> = Vec::with_capacity(2);
    writable_dirs.push(path_to_cstring(&canonical_tmp)?);
    if spec.write_workspace {
        writable_dirs.push(path_to_cstring(&canonical_cwd)?);
    }
    let dev_null = CString::new("/dev/null").unwrap();
    let dev_null_access = LANDLOCK_ACCESS_FS_WRITE_FILE
        | if abi >= 3 {
            LANDLOCK_ACCESS_FS_TRUNCATE
        } else {
            0
        };

    // 预先把所有字符串分配在 fork 之前，确保 pre_exec 闭包内不触发堆分配（async-signal-safe）。
    // 子进程只能通过 errno 向 Command::spawn 返回错误；仅在 Landlock 系统调用本身失败时
    // 返回保留 errno (ENOLINK)，避免把工作区 open() 失败或 EMFILE 误判为沙箱后端失效。
    let hook = move || -> io::Result<()> {
        let landlock_err = || io::Error::from_raw_os_error(libc::ENOLINK);
        // 1) Landlock 要求进程先设置 PR_SET_NO_NEW_PRIVS
        if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
            return Err(landlock_err());
        }
        // 2) 创建仅拦截所有写/改/删能力的规则集（保留常规只读与执行权限）
        let attr = LandlockRulesetAttr {
            handled_access_fs: write_mask,
        };
        let ruleset_fd = unsafe {
            libc::syscall(
                libc::SYS_landlock_create_ruleset,
                &attr as *const LandlockRulesetAttr,
                std::mem::size_of::<LandlockRulesetAttr>(),
                0u32,
            )
        };
        if ruleset_fd < 0 {
            return Err(landlock_err());
        }
        let ruleset_fd = ruleset_fd as i32;

        let add_path_rule = |path: &CString, allowed: u64| -> io::Result<()> {
            let fd = unsafe { libc::open(path.as_ptr(), libc::O_PATH | libc::O_CLOEXEC) };
            if fd < 0 {
                // 工作区/临时目录不可打开属于请求或系统 FD 错误，不标记为 Landlock 失效。
                return Err(io::Error::last_os_error());
            }
            let path_attr = LandlockPathBeneathAttr {
                allowed_access: allowed,
                parent_fd: fd,
            };
            let ret = unsafe {
                libc::syscall(
                    libc::SYS_landlock_add_rule,
                    ruleset_fd,
                    LANDLOCK_RULE_PATH_BENEATH,
                    &path_attr as *const LandlockPathBeneathAttr,
                    0u32,
                )
            };
            unsafe {
                libc::close(fd);
            }
            if ret != 0 {
                Err(landlock_err())
            } else {
                Ok(())
            }
        };

        for dir in &writable_dirs {
            if let Err(e) = add_path_rule(dir, write_mask) {
                unsafe {
                    libc::close(ruleset_fd);
                }
                return Err(e);
            }
        }
        let _ = add_path_rule(&dev_null, dev_null_access);

        // 3) 将规则集施加到当前子进程（从此不可撤销并自动被所有后代进程继承）
        let restrict_ret =
            unsafe { libc::syscall(libc::SYS_landlock_restrict_self, ruleset_fd, 0u32) };
        unsafe {
            libc::close(ruleset_fd);
        }
        if restrict_ret != 0 {
            return Err(landlock_err());
        }
        Ok(())
    };

    let proc = spawn_unix_command(&program, &prog_args, spec, cancel, Some(hook)).map_err(|e| {
        if e.raw_os_error() == Some(libc::ENOLINK) {
            super::backend_error(io::Error::new(
                io::ErrorKind::Unsupported,
                "landlock sandbox unavailable",
            ))
        } else {
            e
        }
    })?;
    Ok((proc, display_cmd))
}

fn path_to_cstring(path: &Path) -> io::Result<CString> {
    CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains NUL byte"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::exec_policy::ExecMode;
    use crate::core::sandbox::{ExecCommand, JobLimits};
    use std::io::Read;

    struct Cleanup(PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn run_sh(
        script: &str,
        cwd: &Path,
        temp_dir: &Path,
        muse_home: Option<&Path>,
        write_workspace: bool,
        backend: LinuxBackendOverride,
    ) -> (i32, String, String) {
        let spec = ExecSpec {
            command: ExecCommand::Shell {
                mode: ExecMode::Sh,
                script: script.to_owned(),
            },
            cwd: cwd.to_path_buf(),
            temp_dir: temp_dir.to_path_buf(),
            sandboxed: true,
            write_workspace,
            limits: JobLimits::default(),
            muse_home: muse_home.map(Path::to_path_buf),
        };
        let (mut proc, _) = spawn_exec_with_override(&spec, None, backend).unwrap();
        let (mut out_pipe, mut err_pipe) = proc.take_pipes().unwrap();
        let out_t = std::thread::spawn(move || {
            let mut s = String::new();
            let _ = out_pipe.read_to_string(&mut s);
            s
        });
        let err_t = std::thread::spawn(move || {
            let mut s = String::new();
            let _ = err_pipe.read_to_string(&mut s);
            s
        });
        let code = proc
            .wait_timeout(15_000)
            .unwrap()
            .expect("sandboxed linux command timed out");
        proc.terminate();
        drop(proc);
        (code, out_t.join().unwrap(), err_t.join().unwrap())
    }

    fn verify_write_boundary(backend: LinuxBackendOverride, check_bwrap_extras: bool) {
        let base = std::env::temp_dir().join(format!(
            "muse-linux-sandbox-{}",
            crate::core::token::generate()
        ));
        let _cleanup = Cleanup(base.clone());
        let workspace = base.join("workspace");
        let hooks = workspace.join(".git").join("hooks");
        let outside = base.join("outside");
        let muse_home = base.join("muse-home");
        let temp_dir = muse_home.join("exec-tmp").join("job_1");
        std::fs::create_dir_all(&hooks).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&temp_dir).unwrap();
        std::fs::write(workspace.join("existing.txt"), "before\n").unwrap();
        std::fs::write(muse_home.join("token"), "SUPER_SECRET_TOKEN\n").unwrap();

        // 1) 只读快路径：连工作区本身都不可写，但可写隔离临时目录
        let ro_target = workspace.join("ro-fail.txt");
        let (code, _, _) = run_sh(
            &format!("echo no > '{}'", ro_target.display()),
            &workspace,
            &temp_dir,
            Some(&muse_home),
            false,
            backend,
        );
        assert_ne!(code, 0, "read-only sandbox must reject workspace writes");
        assert!(!ro_target.exists());

        // 2) 写模式：工作区与 job_temp 可写
        let inside_file = workspace.join("ok.txt");
        let tmp_file = temp_dir.join("scratch.txt");
        let (code, _, err) = run_sh(
            &format!(
                "echo hello > '{}' && echo scratch > '{}'",
                inside_file.display(),
                tmp_file.display()
            ),
            &workspace,
            &temp_dir,
            Some(&muse_home),
            true,
            backend,
        );
        assert_eq!(code, 0, "workspace/temp write should succeed, stderr={err}");
        assert!(
            std::fs::read_to_string(&inside_file)
                .unwrap()
                .contains("hello")
        );
        assert!(
            std::fs::read_to_string(&tmp_file)
                .unwrap()
                .contains("scratch")
        );

        // 3) 写工作区外部必须被内核拒绝
        let outside_file = outside.join("escape.txt");
        let (code, _, _) = run_sh(
            &format!("echo pwn > '{}'", outside_file.display()),
            &workspace,
            &temp_dir,
            Some(&muse_home),
            true,
            backend,
        );
        assert_ne!(code, 0, "outside write must fail in {backend:?}");
        assert!(
            !outside_file.exists(),
            "escaped write boundary in {backend:?}"
        );

        if check_bwrap_extras {
            // 4) bwrap 锁定工作区内 .git/hooks 为只读
            let hook_file = hooks.join("pre-commit");
            let (code, _, _) = run_sh(
                &format!("echo '#!/bin/sh' > '{}'", hook_file.display()),
                &workspace,
                &temp_dir,
                Some(&muse_home),
                true,
                backend,
            );
            assert_ne!(code, 0, "bwrap must block writes to .git/hooks");
            assert!(!hook_file.exists());

            // 5) bwrap 遮蔽 muse_home，沙箱内既不能读也不能写 token 文件（但 job_temp 仍可用）
            let token_file = muse_home.join("token");
            let (code, out, _) = run_sh(
                &format!("cat '{}'", token_file.display()),
                &workspace,
                &temp_dir,
                Some(&muse_home),
                true,
                backend,
            );
            assert_ne!(code, 0, "bwrap must hide muse_home/token from reads");
            assert!(!out.contains("SUPER_SECRET_TOKEN"));
        }
    }

    #[test]
    fn linux_bwrap_sandbox_enforces_workspace_git_hooks_and_muse_home_isolation() {
        if probe().bwrap_path.is_none() {
            eprintln!("skipping bwrap test: bwrap unavailable in current host");
            return;
        }
        verify_write_boundary(LinuxBackendOverride::ForceBwrap, true);
    }

    #[test]
    fn linux_landlock_sandbox_enforces_workspace_write_boundary() {
        if probe().landlock_abi.is_none() {
            eprintln!("skipping landlock test: Landlock LSM unavailable in current kernel");
            return;
        }
        verify_write_boundary(LinuxBackendOverride::ForceLandlock, false);
    }

    #[test]
    fn linux_detect_backend_reports_available_sandbox() {
        let backend = detect_backend(&probe());
        assert_ne!(
            backend,
            SandboxBackend::Unsupported,
            "expected either bwrap or Landlock on modern Linux test runner"
        );
    }
}
