//! The key that seals "Touch ID off", so a plain file write cannot turn it off.
//!
//! The key is a keychain item this app writes itself, so macOS lets only this
//! app read it without asking. The off marker holds HMAC-SHA256(key, LABEL),
//! and a process that cannot read the key cannot write a marker that matches.
//! The key lives only in the login keychain, so a keychain another program puts
//! first in the search list cannot hand the app a key of its own. Reads never
//! show a keychain dialog: a key this app cannot read counts as no key, and
//! Touch ID stays on.

use core_foundation::array::CFArray;
use core_foundation::base::{CFType, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::data::CFData;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::string::{CFString, CFStringRef};
use sha2::{Digest, Sha256};

const SERVICE: &str = "com.enclavis.connect.touch-id";
const ACCOUNT: &str = "off-seal";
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
    fn SecKeychainOpen(path: *const std::ffi::c_char, keychain: *mut CFTypeRef) -> i32;
    fn SecItemAdd(attributes: CFDictionaryRef, result: *mut CFTypeRef) -> i32;
    fn SecItemCopyMatching(query: CFDictionaryRef, result: *mut CFTypeRef) -> i32;
    fn SecItemDelete(query: CFDictionaryRef) -> i32;
    fn SecRandomCopyBytes(rnd: *const std::ffi::c_void, count: usize, bytes: *mut u8) -> i32;
    fn SecKeychainSetUserInteractionAllowed(state: u8) -> i32;
}

fn login_keychain() -> Option<CFType> {
    let path = std::ffi::CString::new(format!("{}/Library/Keychains/login.keychain-db", std::env::var("HOME").ok()?)).ok()?;
    let mut keychain: CFTypeRef = std::ptr::null();
    (unsafe { SecKeychainOpen(path.as_ptr(), &mut keychain) } == 0 && !keychain.is_null()).then(|| unsafe { CFType::wrap_under_create_rule(keychain) })
}

/// The key's item in the login keychain only: `kSecUseKeychain` to add, `kSecMatchSearchList` otherwise.
fn query(adding: bool, extra: &[(CFStringRef, CFType)]) -> Option<CFDictionary<CFType, CFType>> {
    let keychain = login_keychain()?;
    let name = |key: CFStringRef| unsafe { CFString::wrap_under_get_rule(key) }.as_CFType();
    let mut pairs = vec![
        (name(unsafe { kSecClass }), name(unsafe { kSecClassGenericPassword })),
        (name(unsafe { kSecAttrService }), CFString::new(SERVICE).as_CFType()),
        (name(unsafe { kSecAttrAccount }), CFString::new(ACCOUNT).as_CFType()),
    ];
    pairs.push(if adding { (name(unsafe { kSecUseKeychain }), keychain) } else { (name(unsafe { kSecMatchSearchList }), CFArray::from_CFTypes(&[keychain]).as_CFType()) });
    pairs.extend(extra.iter().map(|(key, value)| (name(*key), value.clone())));
    Some(CFDictionary::from_CFType_pairs(&pairs))
}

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
    Sha256::new().chain_update(pad(0x5c)).chain_update(inner).finalize().iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Makes the key while Touch ID is on, so it already belongs to this app before anyone could plant one.
pub(crate) fn ensure() { if read().is_none() { let _ = add(); } }

fn remove() { if let Some(old) = query(false, &[]) { quietly(|| unsafe { SecItemDelete(old.as_concrete_TypeRef()) }); } }

/// What the off marker must hold. A key this app cannot read is replaced when macOS lets it go
/// without a dialog; otherwise there is nothing to seal with and Touch ID stays on.
pub(crate) fn seal() -> Option<String> { read().or_else(|| { remove(); add() }).map(|key| tag(&key)) }

pub(crate) fn matches(marker: &str) -> bool { read().is_some_and(|key| tag(&key) == marker.trim()) }

/// A new key, so a marker copied while Touch ID was off never counts again.
pub(crate) fn rotate() { remove(); let _ = add(); }
