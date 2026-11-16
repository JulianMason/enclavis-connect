//! The key that seals "Touch ID off", so a plain file write cannot turn it off.
//!
//! The key is a keychain item this app writes itself, so macOS lets only this
//! app read it without asking. The off marker holds HMAC-SHA256(key, LABEL),
//! and a process that cannot read the key cannot write a marker that matches.
//! The key lives only in the login keychain, so a keychain another program puts
//! first in the search list cannot hand the app a key of its own. Reads never
//! show a keychain dialog: a key this app cannot read counts as no key, and
//! Touch ID stays on.
//!
//! Each build keeps its own key, named by its code hash. A preview build is
//! signed ad hoc, so an update has a new code hash, and macOS will not let it
//! read or delete the key the old build wrote without a dialog. The new build
//! never asks: the old marker does not match, Touch ID is on, and the new build
//! makes its own key, so one Touch ID confirm can turn it off again. Keys of
//! other builds are deleted when macOS allows it with no dialog, and left
//! unread otherwise.

use core_foundation::array::CFArray;
use core_foundation::base::{CFType, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::data::CFData;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::string::{CFString, CFStringRef};
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

const SERVICE: &str = "com.enclavis.connect.touch-id";
const LABEL: &[u8] = b"touch-id-off";

#[link(name = "Security", kind = "framework")]
unsafe extern "C" {
    static kSecClass: CFStringRef;
    static kSecClassGenericPassword: CFStringRef;
    static kSecAttrService: CFStringRef;
    static kSecAttrAccount: CFStringRef;
    static kSecValueData: CFStringRef;
    static kSecReturnData: CFStringRef;
    static kSecUseKeychain: CFStringRef;
    static kSecMatchSearchList: CFStringRef;
    static kSecReturnAttributes: CFStringRef;
    static kSecMatchLimit: CFStringRef;
    static kSecMatchLimitAll: CFStringRef;
    static kSecCodeInfoUnique: CFStringRef;
    fn SecCodeCopySelf(flags: u32, code: *mut CFTypeRef) -> i32;
    fn SecCodeCopySigningInformation(code: CFTypeRef, flags: u32, information: *mut CFDictionaryRef) -> i32;
    fn SecKeychainOpen(path: *const std::ffi::c_char, keychain: *mut CFTypeRef) -> i32;
    fn SecItemAdd(attributes: CFDictionaryRef, result: *mut CFTypeRef) -> i32;
    fn SecItemCopyMatching(query: CFDictionaryRef, result: *mut CFTypeRef) -> i32;
    fn SecItemDelete(query: CFDictionaryRef) -> i32;
    fn SecRandomCopyBytes(rnd: *const std::ffi::c_void, count: usize, bytes: *mut u8) -> i32;
    fn SecKeychainSetUserInteractionAllowed(state: u8) -> i32;
}

fn hex(bytes: &[u8]) -> String { bytes.iter().map(|byte| format!("{byte:02x}")).collect() }

/// This build's code hash, or the hash of its file when macOS cannot say.
fn identity() -> &'static str {
    static IDENTITY: OnceLock<String> = OnceLock::new();
    IDENTITY.get_or_init(|| {
        let mut code: CFTypeRef = std::ptr::null();
        let signed = (unsafe { SecCodeCopySelf(0, &mut code) } == 0 && !code.is_null()).then(|| unsafe { CFType::wrap_under_create_rule(code) }).and_then(|code| {
            let mut information: CFDictionaryRef = std::ptr::null();
            // kSecCSSigningInformation
            if unsafe { SecCodeCopySigningInformation(code.as_CFTypeRef(), 1 << 1, &mut information) } != 0 || information.is_null() { return None; }
            let information: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_create_rule(information) };
            information.find(unsafe { CFString::wrap_under_get_rule(kSecCodeInfoUnique) })?.downcast::<CFData>().map(|unique| hex(unique.bytes()))
        });
        signed.unwrap_or_else(|| hex(&Sha256::digest(std::env::current_exe().and_then(std::fs::read).unwrap_or_default())))
    })
}

fn account() -> String { format!("off-seal-{}", identity()) }

fn login_keychain() -> Option<CFType> {
    let path = std::ffi::CString::new(format!("{}/Library/Keychains/login.keychain-db", std::env::var("HOME").ok()?)).ok()?;
    let mut keychain: CFTypeRef = std::ptr::null();
    (unsafe { SecKeychainOpen(path.as_ptr(), &mut keychain) } == 0 && !keychain.is_null()).then(|| unsafe { CFType::wrap_under_create_rule(keychain) })
}

fn name(key: CFStringRef) -> CFType { unsafe { CFString::wrap_under_get_rule(key) }.as_CFType() }

/// One build's item in the login keychain only: `kSecUseKeychain` to add, `kSecMatchSearchList` otherwise.
/// With no account it matches the items of every build.
fn query_for(account: Option<&str>, adding: bool, extra: &[(CFStringRef, CFType)]) -> Option<CFDictionary<CFType, CFType>> {
    let keychain = login_keychain()?;
    let mut pairs = vec![
        (name(unsafe { kSecClass }), name(unsafe { kSecClassGenericPassword })),
        (name(unsafe { kSecAttrService }), CFString::new(SERVICE).as_CFType()),
    ];
    pairs.extend(account.map(|account| (name(unsafe { kSecAttrAccount }), CFString::new(account).as_CFType())));
    pairs.push(if adding { (name(unsafe { kSecUseKeychain }), keychain) } else { (name(unsafe { kSecMatchSearchList }), CFArray::from_CFTypes(&[keychain]).as_CFType()) });
    pairs.extend(extra.iter().map(|(key, value)| (name(*key), value.clone())));
    Some(CFDictionary::from_CFType_pairs(&pairs))
}

fn query(adding: bool, extra: &[(CFStringRef, CFType)]) -> Option<CFDictionary<CFType, CFType>> { query_for(Some(&account()), adding, extra) }

/// Runs a keychain call with dialogs switched off for this process.
fn quietly<T>(call: impl FnOnce() -> T) -> T {
    unsafe { SecKeychainSetUserInteractionAllowed(0) };
    let answer = call();
    unsafe { SecKeychainSetUserInteractionAllowed(1) };
    answer
}

fn read() -> Option<Vec<u8>> {
    let request = query(false, &[(unsafe { kSecReturnData }, CFBoolean::true_value().as_CFType())])?;
    let mut found: CFTypeRef = std::ptr::null();
    let status = quietly(|| unsafe { SecItemCopyMatching(request.as_concrete_TypeRef(), &mut found) });
    if status != 0 || found.is_null() { return None; }
    Some(unsafe { CFData::wrap_under_create_rule(found as _) }.bytes().to_vec()).filter(|key| key.len() == 32)
}

fn add() -> Option<Vec<u8>> {
    let mut key = vec![0u8; 32];
    if unsafe { SecRandomCopyBytes(std::ptr::null(), key.len(), key.as_mut_ptr()) } != 0 { return None; }
    let item = query(true, &[(unsafe { kSecValueData }, CFData::from_buffer(&key).as_CFType())])?;
    (quietly(|| unsafe { SecItemAdd(item.as_concrete_TypeRef(), std::ptr::null_mut()) }) == 0).then_some(key)
}

fn tag(key: &[u8]) -> String {
    let pad = |byte: u8| key.iter().copied().chain(std::iter::repeat(0).take(64 - key.len())).map(move |k| k ^ byte).collect::<Vec<u8>>();
    let inner = Sha256::new().chain_update(pad(0x36)).chain_update(LABEL).finalize();
    hex(&Sha256::new().chain_update(pad(0x5c)).chain_update(inner).finalize())
}

/// Deletes the keys other builds left, by name only, so nothing is read. macOS refuses
/// with no dialog when a key belongs to a build it does not trust, and that key stays.
fn clear_other_builds() {
    let own = account();
    let Some(request) = query_for(None, false, &[(unsafe { kSecReturnAttributes }, CFBoolean::true_value().as_CFType()), (unsafe { kSecMatchLimit }, name(unsafe { kSecMatchLimitAll }))]) else { return };
    let mut found: CFTypeRef = std::ptr::null();
    if quietly(|| unsafe { SecItemCopyMatching(request.as_concrete_TypeRef(), &mut found) }) != 0 || found.is_null() { return; }
    let items: CFArray<CFDictionary<CFString, CFType>> = unsafe { CFArray::wrap_under_create_rule(found as _) };
    let others: Vec<String> = items.iter().filter_map(|item| item.find(unsafe { CFString::wrap_under_get_rule(kSecAttrAccount) })?.downcast::<CFString>().map(|account| account.to_string())).filter(|account| *account != own).collect();
    for other in others {
        if let Some(old) = query_for(Some(&other), false, &[]) { quietly(|| unsafe { SecItemDelete(old.as_concrete_TypeRef()) }); }
    }
}

/// Makes this build's key while Touch ID is on, so it already belongs to this build before anyone could plant one.
pub(crate) fn ensure() { if read().is_none() && add().is_some() { clear_other_builds(); } }

fn remove() { if let Some(old) = query(false, &[]) { quietly(|| unsafe { SecItemDelete(old.as_concrete_TypeRef()) }); } }

/// What the off marker must hold. A key this app cannot read is replaced when macOS lets it go
/// without a dialog; otherwise there is nothing to seal with and Touch ID stays on.
pub(crate) fn seal() -> Option<String> { read().or_else(|| { remove(); add() }).map(|key| tag(&key)) }

pub(crate) fn matches(marker: &str) -> bool { read().is_some_and(|key| tag(&key) == marker.trim()) }

/// A new key, so a marker copied while Touch ID was off never counts again.
pub(crate) fn rotate() { remove(); let _ = add(); }
