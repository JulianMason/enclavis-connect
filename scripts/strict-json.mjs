const isWhitespace = (character) => /\s/.test(character);

const duplicateKeyScan = (text, label) => {
  let index = 0;
  const fail = (message) => { throw new Error(`${label}: ${message}`); };
  const skipWhitespace = () => { while (index < text.length && isWhitespace(text[index])) index += 1; };
  const parseString = () => {
    if (text[index] !== '"') fail(`expected string at offset ${index}`);
    const start = index;
    index += 1;
    while (index < text.length) {
      if (text[index] === "\\") { index += 2; continue; }
      if (text[index] === '"') {
        index += 1;
        try { return JSON.parse(text.slice(start, index)); } catch { fail(`invalid string at offset ${start}`); }
      }
      index += 1;
    }
    fail(`unterminated string at offset ${start}`);
  };
  const parseValue = () => {
    skipWhitespace();
    if (text[index] === '{') {
      index += 1;
      skipWhitespace();
      const keys = new Set();
      if (text[index] === '}') { index += 1; return; }
      while (index < text.length) {
        skipWhitespace();
        const key = parseString();
        if (keys.has(key)) fail(`duplicate object key ${JSON.stringify(key)}`);
        keys.add(key);
        skipWhitespace();
        if (text[index] !== ':') fail(`expected ':' after object key at offset ${index}`);
        index += 1;
        parseValue();
        skipWhitespace();
        if (text[index] === '}') { index += 1; return; }
        if (text[index] !== ',') fail(`expected ',' or '}' at offset ${index}`);
        index += 1;
      }
      fail("unterminated object");
    }
    if (text[index] === '[') {
      index += 1;
      skipWhitespace();
      if (text[index] === ']') { index += 1; return; }
      while (index < text.length) {
        parseValue();
        skipWhitespace();
        if (text[index] === ']') { index += 1; return; }
        if (text[index] !== ',') fail(`expected ',' or ']' at offset ${index}`);
        index += 1;
      }
      fail("unterminated array");
    }
    if (text[index] === '"') { parseString(); return; }
    const start = index;
    while (index < text.length && !/[\s,\]}]/.test(text[index])) index += 1;
    if (start === index) fail(`expected JSON value at offset ${index}`);
  };
  parseValue();
  skipWhitespace();
  if (index !== text.length) fail(`unexpected trailing data at offset ${index}`);
};

export const parseJsonWithoutDuplicateKeys = (text, label = "JSON") => {
  duplicateKeyScan(String(text), label);
  return JSON.parse(text);
};
