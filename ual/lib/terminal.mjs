// Turns a recorded terminal screen into the plain text a person would read on it.
export const screenText = (raw) => raw
  .replace(/\x1b\][^\x07]*\x07/g, "")
  .replace(/\x1b\[[0-9;?<>=]*[a-zA-Z]/g, "")
  .replace(/\x1b[()][A-Z0-9]|\x1b[=>78]/g, "")
  .replace(/\r/g, "")
  .split("\n").filter((line) => line.trim()).join("\n");
