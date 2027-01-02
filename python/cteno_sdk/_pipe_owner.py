"""Windows: whose process serves a named pipe.

Pipe names are machine-wide and go to whoever asks first, so while the daemon is down another account can
take its name. The owner of the pipe object is set by the kernel and needs administrator rights to fake.
Also embedded into the browser helper SDK (cteno-host-browser/src/helpers.rs): standard library only.
"""


def require_own_pipe(handle):
    """Raise RuntimeError unless the server of the open pipe ``handle`` runs as this account. Sends nothing."""
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    security = ctypes.WinDLL("advapi32", use_last_error=True)
    pointer, dword = ctypes.c_void_p, wintypes.DWORD
    kernel.GetCurrentProcess.restype = pointer
    kernel.OpenProcess.restype = pointer
    kernel.OpenProcess.argtypes = [dword, wintypes.BOOL, dword]
    kernel.CloseHandle.argtypes = [pointer]
    kernel.LocalFree.argtypes = [pointer]
    kernel.GetNamedPipeServerProcessId.argtypes = [pointer, ctypes.POINTER(dword)]
    security.OpenProcessToken.argtypes = [pointer, dword, ctypes.POINTER(pointer)]
    security.GetTokenInformation.argtypes = [pointer, ctypes.c_int, pointer, dword, ctypes.POINTER(dword)]
    security.GetSecurityInfo.argtypes = [pointer, ctypes.c_int, dword] + [ctypes.POINTER(pointer)] * 5
    security.ConvertSidToStringSidW.argtypes = [pointer, ctypes.POINTER(pointer)]

    def check(ok):
        if not ok:
            raise ctypes.WinError(ctypes.get_last_error())

    def text(sid):
        out = pointer()
        check(security.ConvertSidToStringSidW(sid, ctypes.byref(out)))
        try:
            return ctypes.wstring_at(out.value)
        finally:
            kernel.LocalFree(out)

    def account_of(process):
        token = pointer()
        check(security.OpenProcessToken(process, 0x0008, ctypes.byref(token)))  # TOKEN_QUERY
        try:
            user, size = (pointer * 16)(), dword()
            check(security.GetTokenInformation(token, 1, user, ctypes.sizeof(user), ctypes.byref(size)))  # TokenUser
            return text(user[0])
        finally:
            kernel.CloseHandle(token)

    try:
        me = account_of(kernel.GetCurrentProcess())
        sid, descriptor = pointer(), pointer()
        # SE_KERNEL_OBJECT, OWNER_SECURITY_INFORMATION
        code = security.GetSecurityInfo(handle, 6, 1, ctypes.byref(sid), None, None, None, ctypes.byref(descriptor))
        if code:
            raise ctypes.WinError(code)
        try:
            owner = text(sid)
        finally:
            kernel.LocalFree(descriptor)
        if owner == "S-1-5-32-544":
            # Made by an elevated administrator: the group does not say which one, the process does.
            pid = dword()
            check(kernel.GetNamedPipeServerProcessId(handle, ctypes.byref(pid)))
            process = kernel.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
            check(process)
            try:
                owner = account_of(process)
            finally:
                kernel.CloseHandle(process)
    except OSError as error:
        raise RuntimeError("could not check which account serves the Cteno pipe, so nothing was sent: %s" % error)
    if owner != me:
        raise RuntimeError("the Cteno pipe is held by another account (%s), not by your Cteno. Nothing was sent" % owner)
