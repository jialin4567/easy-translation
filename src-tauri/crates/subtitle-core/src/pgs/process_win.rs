//! 子进程树管理：取消/超时/退出时保证整个进程树被回收。
//!
//! - Windows：创建 Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）并把子进程加入，
//!   关闭句柄（进程退出、任务取消、对象 Drop）时系统自动终止整棵进程树。
//! - Unix：子进程通过 `pre_exec` 进入独立进程组，取消时先 `SIGTERM` 整个进程组，
//!   3 秒宽限后再 `SIGKILL`。

#[cfg(unix)]
mod platform {
    /// 绑定一个已启动子进程的进程树句柄。
    #[derive(Debug, Clone)]
    pub struct ProcessTree {
        pid: Option<i32>,
    }

    impl ProcessTree {
        pub fn attach(pid: Option<u32>) -> Self {
            Self {
                pid: pid.map(|value| value as i32),
            }
        }

        /// 优雅终止：向整个进程组发送 `SIGTERM`。
        pub fn terminate(&self) {
            if let Some(pid) = self.pid {
                // 负 pid 表示进程组；子进程已在 pre_exec 中 setpgid(0, 0)。
                unsafe {
                    libc::kill(-pid, libc::SIGTERM);
                }
            }
        }

        /// 强制终止：向整个进程组发送 `SIGKILL`。
        pub fn kill(&self) {
            if let Some(pid) = self.pid {
                unsafe {
                    libc::kill(-pid, libc::SIGKILL);
                }
            }
        }
    }
}

#[cfg(windows)]
mod platform {
    use std::ffi::c_void;

    use windows_sys::Win32::Foundation::{CloseHandle, FALSE, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    /// 绑定一个已启动子进程的 Job Object。
    pub struct ProcessTree {
        job: HANDLE,
        pid: Option<u32>,
    }

    // HANDLE 是指针句柄，但 Job Object 句柄可跨线程安全使用。
    unsafe impl Send for ProcessTree {}
    unsafe impl Sync for ProcessTree {}

    impl ProcessTree {
        pub fn attach(pid: Option<u32>) -> Self {
            let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if job.is_null() {
                return Self { job, pid };
            }

            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            unsafe {
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
            }

            if let Some(pid) = pid {
                let process =
                    unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, FALSE, pid) };
                if !process.is_null() {
                    unsafe {
                        AssignProcessToJobObject(job, process);
                        CloseHandle(process);
                    }
                }
            }

            Self { job, pid }
        }

        /// Windows 没有 SIGTERM：直接终止 Job Object 内的所有进程。
        pub fn terminate(&self) {
            if !self.job.is_null() {
                unsafe {
                    TerminateJobObject(self.job, 1);
                }
            }
        }

        pub fn kill(&self) {
            self.terminate();
        }

        pub fn pid(&self) -> Option<u32> {
            self.pid
        }
    }

    impl Drop for ProcessTree {
        fn drop(&mut self) {
            if !self.job.is_null() {
                // 关闭 Job Object 句柄：KILL_ON_JOB_CLOSE 会回收剩余子进程。
                unsafe {
                    CloseHandle(self.job);
                }
                self.job = std::ptr::null_mut();
            }
        }
    }
}

#[cfg(not(any(unix, windows)))]
mod platform {
    #[derive(Debug, Clone)]
    pub struct ProcessTree;

    impl ProcessTree {
        pub fn attach(_pid: Option<u32>) -> Self {
            Self
        }

        pub fn terminate(&self) {}

        pub fn kill(&self) {}
    }
}

pub use platform::ProcessTree;
