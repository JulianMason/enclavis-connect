/* The words for the computer Connect runs on. A Mac keeps its own words; Linux
   and Windows get plain ones. The page is served on the same computer as
   Connect, so the browser it runs in names that computer. */
const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;

export const MAC = agent.includes("Mac");
const WINDOWS = agent.includes("Windows");

export const THIS_MAC = MAC ? "this Mac" : "this computer";
export const THIS_MAC_UP = MAC ? "This Mac" : "This computer";
export const YOUR_MAC = MAC ? "your Mac" : "your computer";
export const YOUR_MAC_UP = MAC ? "Your Mac" : "Your computer";
export const FINDER = MAC ? "Finder" : WINDOWS ? "File Explorer" : "Files";
/** Where sign ins are kept: the keychain on a Mac, a sealed file elsewhere. */
export const KEYCHAIN = MAC ? "your Mac keychain" : "a sealed file on this computer";
