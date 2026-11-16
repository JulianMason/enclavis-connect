//! connectd runs this executable with one open socket as fd 3 and asks: is the
//! process that opened that socket this same app? Node cannot read a Unix
//! socket's peer, so the check lives here, in the code it vouches for.
//!
//! The peer is named by the audit token the kernel recorded when it connected,
//! not by its pid, so a process that connects and then execs this app is not
//! taken for it. The peer must satisfy this executable's own designated
//! requirement: the same signing certificate and identifier for a signed
//! release, the same code hash for an ad hoc preview.

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::c_void;
    use std::ptr::null;

    type CFTypeRef = *const c_void;

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecGuestAttributeAudit: CFTypeRef;
        fn SecCodeCopySelf(flags: u32, code: *mut CFTypeRef) -> i32;
        fn SecCodeCopyDesignatedRequirement(code: CFTypeRef, flags: u32, requirement: *mut CFTypeRef) -> i32;
        fn SecCodeCopyGuestWithAttributes(host: CFTypeRef, attributes: CFTypeRef, flags: u32, guest: *mut CFTypeRef) -> i32;
        fn SecCodeCheckValidity(code: CFTypeRef, flags: u32, requirement: CFTypeRef) -> i32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;
        fn CFDataCreate(allocator: CFTypeRef, bytes: *const u8, length: isize) -> CFTypeRef;
        fn CFDictionaryCreate(allocator: CFTypeRef, keys: *const CFTypeRef, values: *const CFTypeRef, count: isize, key_callbacks: *const c_void, value_callbacks: *const c_void) -> CFTypeRef;
        fn CFRelease(value: CFTypeRef);
    }

    /// Releases what it holds when it goes out of scope.
    struct Owned(CFTypeRef);
    impl Drop for Owned {
        fn drop(&mut self) { if !self.0.is_null() { unsafe { CFRelease(self.0) } } }
    }

    pub(super) fn peer_is_this_app(fd: i32) -> bool {
        let mut token = [0u8; 32];
        let mut length = token.len() as libc::socklen_t;
        if unsafe { libc::getsockopt(fd, 0, libc::LOCAL_PEERTOKEN, token.as_mut_ptr().cast(), &mut length) } != 0 || length as usize != token.len() { return false; }
        unsafe {
            let mut me = Owned(null());
            if SecCodeCopySelf(0, &mut me.0) != 0 { return false; }
            let mut requirement = Owned(null());
            if SecCodeCopyDesignatedRequirement(me.0, 0, &mut requirement.0) != 0 { return false; }
            let audit = Owned(CFDataCreate(null(), token.as_ptr(), token.len() as isize));
            let keys = [kSecGuestAttributeAudit];
            let values = [audit.0];
            let attributes = Owned(CFDictionaryCreate(null(), keys.as_ptr(), values.as_ptr(), 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks));
            let mut peer = Owned(null());
            if SecCodeCopyGuestWithAttributes(null(), attributes.0, 0, &mut peer.0) != 0 { return false; }
            SecCodeCheckValidity(peer.0, 0, requirement.0) == 0
        }
    }
}

/// Exit status 0 when the peer on `fd` is this app, 1 when it is not or cannot be told.
pub fn run(fd: i32) -> i32 {
    #[cfg(target_os = "macos")]
    { if mac::peer_is_this_app(fd) { 0 } else { 1 } }
    #[cfg(not(target_os = "macos"))]
    { let _ = fd; 1 }
}
