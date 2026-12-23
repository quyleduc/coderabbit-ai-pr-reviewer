/** Read-only GitHub access for deep review outside the action. GET requests only. */
export function createGitHubReader(repository, token) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('scope')
  const get = async (path, accept = 'application/vnd.github+json') => {
    const response = await fetch(`https://api.github.com/repos/${repository}${path}`, {
      headers: {accept, ...(token ? {authorization: `Bearer ${token}`} : {})},
      signal: AbortSignal.timeout(120000)
    })
    if (response.status === 404 && path.startsWith('/contents/')) return null
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status} for ${path.split('?')[0]}`)
    return response
  }
  const json = async path => (await get(path)).json()
  return {
    json,
    archive: async sha => new Uint8Array(await (await get(`/tarball/${sha}`)).arrayBuffer()),
    mergeBase: async (base, head) => (await json(`/compare/${base}...${head}?per_page=1`)).merge_base_commit.sha,
    blobs: async sha => {
      const {tree, truncated} = await json(`/git/trees/${sha}?recursive=1`)
      return truncated ? null : new Map(tree.filter(entry => entry.type === 'blob').map(entry => [entry.path, entry.sha]))
    },
    content: async (path, sha) =>
      (await get(`/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`,
        'application/vnd.github.raw+json'))?.text() ?? null
  }
}
