/// Use the inherited hard descriptor limit for the serving process when the OS permits.
pub fn raise_open_file_limit() {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: getrlimit writes to a valid rlimit.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0
        || limit.rlim_cur == limit.rlim_max
    {
        return;
    }
    let target = limit.rlim_max;
    #[cfg(target_os = "macos")]
    let target = {
        // Darwin enforces kern.maxfilesperproc even when the hard limit is infinite.
        let mut max_files: libc::c_int = 0;
        let mut size = std::mem::size_of_val(&max_files);
        // SAFETY: the named integer sysctl writes at most size bytes to max_files.
        if unsafe {
            libc::sysctlbyname(
                c"kern.maxfilesperproc".as_ptr(),
                std::ptr::from_mut(&mut max_files).cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        } != 0
            || max_files <= 0
        {
            return;
        }
        target.min(max_files as libc::rlim_t)
    };
    #[cfg(target_os = "android")]
    let target = target.min(4096 as libc::rlim_t);
    if target > limit.rlim_cur {
        limit.rlim_cur = target;
        // SAFETY: limit preserves the inherited hard limit. A failed raise leaves it unchanged.
        unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) };
    }
}
