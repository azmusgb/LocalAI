// The first-run card: says where the assistant runs.
async function getJson(url, fetchImpl = fetch) {
  const r = await fetchImpl(url);
  return r.json();
}

async function cardText(fetchImpl) {
  try {
    const s = await getJson('/api/status', fetchImpl);
    return s.local ? 'Running on this computer' : 'Running remotely';
  } catch {
    return 'Status unavailable';
  }
}

module.exports = { getJson, cardText };
