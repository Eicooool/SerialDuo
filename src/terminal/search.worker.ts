// Run user regular expressions off the UI thread so a slow search can be cancelled.
self.onmessage = ({ data: { text, query, regex, sensitive, index } }) => {
  try {
    const source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const expression = new RegExp(source, sensitive ? 'gm' : 'gim');
    const hits = [];
    for (const match of text.matchAll(expression)) {
      if (match[0]) hits.push([match.index, match[0].length]);
    }
    const pos = (index % hits.length + hits.length) % hits.length;
    self.postMessage({ hit: hits[pos], pos, count: hits.length });
  } catch {
    self.postMessage({ error: true });
  }
};
