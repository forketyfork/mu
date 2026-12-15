// Only these three components ever reach gh. Ignore the selected tab, query and fragment.
export function pullKey(url) {
  if (typeof url !== 'string') return null;
  const match =
    /^https?:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]{1,100})\/pull\/([1-9]\d{0,9})(?:[/?#][^\s]*)?$/i.exec(
      url,
    );
  if (!match || ['.', '..'].includes(match[2])) return null;
  return (match[1] + '/' + match[2] + '/' + match[3]).toLowerCase();
}

export function pullURL(key) {
  const [owner, repo, number] = key.split('/');
  return 'https://github.com/' + owner + '/' + repo + '/pull/' + number;
}

export function pullFromHash(hash) {
  const match = /^#pulls\/([^/]+\/[^/]+\/\d+)$/.exec(hash);
  return match && pullKey(pullURL(match[1]));
}

export function pullLabel(key) {
  return key.replace(/\/(\d+)$/, ' #$1');
}
