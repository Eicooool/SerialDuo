// Run user regular expressions off the UI thread so a slow search can be cancelled.
self.onmessage = ({ data: { text, query, regex, sensitive, index, history, timestamps } }) => {
  try {
    const source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const expression = new RegExp(source, sensitive ? 'gm' : 'gim');
    const hits: number[][] = [];
    function collect(value: string, offset: number) {
      for (const match of value.matchAll(expression)) {
        if (match[0]) hits.push([offset + match.index, match[0].length]);
      }
    }
    if (history) {
      // History matches device lines, but the selection offset includes the displayed timestamp.
      let offset = 0;
      for (const line of text.split('\n')) {
        const start = timestamps ? line.indexOf('] ') + 2 : 0;
        collect(line.slice(start), offset + start);
        offset += line.length + 1;
      }
    } else {
      collect(text, 0);
    }
    const pos = (index % hits.length + hits.length) % hits.length;
    self.postMessage({ hit: hits[pos], pos, count: hits.length });
  } catch {
    self.postMessage({ error: true });
  }
};
