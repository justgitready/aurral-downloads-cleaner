// The plugin's log lines, each a sentence: it ends with a period, unless it
// already ends with one, a question or exclamation mark, or a colon that
// introduces the lines after it.
export const sentence = (text) => {
  const line = String(text).trimEnd();
  return !line || /[.!?:…]$/.test(line) ? line : `${line}.`;
};

export const log = (message) => console.log(sentence(message));
export const warn = (message) => console.warn(sentence(message));
