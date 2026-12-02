/**
 * Reddit-aware fetching. Reddit's own server-rendered page is tried first
 * (tryShreddit: solve the JS challenge, fetch the slug URL). Then, when
 * WEBFETCH_REDLIB_URL is set, a self-hosted Redlib instance (full nested comment
 * threads, but Reddit 403s it for logged-out use since Nov 2026); any failure
 * falls through to the older chain. Reddit blocks default fetch
 * UAs but accepts:
 *   1. <canonical>.json + Chrome UA → structured JSON with post + comments
 *   2. old.reddit.com/<path> + Chrome UA → SSR HTML fallback
 *   3. <canonical> + FeedFetcher-Google UA → full SSR shreddit HTML (fragile)
 *
 * Share links (/s/<id>) must be redirect-resolved to canonical
 * (/r/<sub>/comments/<id>/<slug>/) before any of these tricks work.
 */
import { parseRedlibListing, parseRedlibPost } from './redlib.js'
import {
  parseShredditPost,
  shredditListingPosts,
  shredditMorePostsUrl,
  solveChallenge,
} from './shreddit.js'

const CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.7632.109 Safari/537.36'
const FEEDFETCHER_UA = 'FeedFetcher-Google; (+http://www.google.com/feedfetcher.html)'

export interface RedditResult {
  ok: boolean
  content: string
  bytes: number
  /** The canonical reddit.com URL (after share-link resolution, no query/hash). */
  canonicalUrl: string
  /** The actual endpoint hit (e.g. .../comments/.../foo.json). */
  finalUrl: string
  method: string
  /** Post title, when available (parsed from JSON or Reddit HTML). */
  title?: string
  error?: string
}

const REDDIT_HOSTS = new Set([
  'reddit.com',
  'www.reddit.com',
  'old.reddit.com',
  'np.reddit.com',
  'm.reddit.com',
])

export function isRedditUrl(url: string): boolean {
  try {
    return REDDIT_HOSTS.has(new URL(url).hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * Follow redirects on share links (/s/<id>) to discover the canonical
 * /r/<sub>/comments/<id>/<slug>/ URL. For canonical URLs, returns input.
 */
async function resolveCanonicalUrl(url: string): Promise<string> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url
  }
  if (!/^\/r\/[^/]+\/s\//.test(parsed.pathname)) return url
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      headers: { 'User-Agent': CHROME_UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(10000),
    })
    return response.url || url
  } catch {
    return url
  }
}

/**
 * Strip query/fragment, normalize to www.reddit.com/r/<sub>/comments/<id>/<slug>/
 */
function toCanonicalPath(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (!/^\/r\/[^/]+\/comments\//.test(parsed.pathname)) return null
    parsed.host = 'www.reddit.com'
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return null
  }
}

interface RedditPost {
  title?: string
  author?: string
  subreddit?: string
  score?: number
  num_comments?: number
  selftext?: string
  url?: string
  permalink?: string
  is_self?: boolean
  link_flair_text?: string
  created_utc?: number
}

interface RedditComment {
  author?: string
  body?: string
  score?: number
  replies?: { data?: { children?: Array<{ kind: string; data: RedditComment }> } } | string
}

const MAX_TOP_COMMENTS = 20
const MAX_DEPTH = 2
const MAX_OUTPUT_BYTES = 30000

function formatRedditJson(data: unknown): string {
  if (!Array.isArray(data) || data.length < 1) {
    return 'Reddit returned unexpected JSON shape'
  }
  const postListing = data[0] as { data?: { children?: Array<{ data: RedditPost }> } }
  const post = postListing?.data?.children?.[0]?.data
  if (!post) return 'Reddit returned no post data'

  const lines: string[] = []
  lines.push(`# ${post.title ?? '(untitled)'}`)
  const meta: string[] = []
  if (post.author) meta.push(`u/${post.author}`)
  if (post.subreddit) meta.push(`r/${post.subreddit}`)
  if (typeof post.score === 'number') meta.push(`${post.score} points`)
  if (typeof post.num_comments === 'number') meta.push(`${post.num_comments} comments`)
  if (post.link_flair_text) meta.push(`[${post.link_flair_text}]`)
  if (meta.length) lines.push(meta.join(' | '))
  if (post.url && !post.is_self) lines.push(`Link: ${post.url}`)
  lines.push('')

  if (post.selftext && post.selftext.trim()) {
    lines.push(post.selftext.trim())
    lines.push('')
  }

  // Comments
  const commentsListing = data[1] as
    { data?: { children?: Array<{ kind: string; data: RedditComment }> } } | undefined
  const topComments = commentsListing?.data?.children ?? []
  const realComments = topComments.filter((c) => c.kind === 't1')
  if (realComments.length === 0) {
    lines.push('(no comments)')
    return lines.join('\n')
  }

  lines.push('## Comments')
  lines.push('')
  let count = 0
  for (const c of realComments) {
    if (count >= MAX_TOP_COMMENTS) break
    formatComment(c.data, 0, lines)
    count++
  }
  let out = lines.join('\n')
  if (out.length > MAX_OUTPUT_BYTES) {
    out = out.slice(0, MAX_OUTPUT_BYTES) + '\n\n…(truncated)'
  }
  return out
}

function formatComment(c: RedditComment, depth: number, out: string[]): void {
  if (depth > MAX_DEPTH) return
  const indent = '  '.repeat(depth)
  const header = `${indent}[u/${c.author ?? '?'} | ${c.score ?? 0} pts]`
  out.push(header)
  const body = (c.body ?? '').trim()
  if (body) {
    for (const line of body.split('\n')) out.push(`${indent}${line}`)
  }
  out.push('')
  // Recurse into replies
  if (c.replies && typeof c.replies !== 'string') {
    const children = c.replies.data?.children ?? []
    for (const child of children) {
      if (child.kind !== 't1') continue
      formatComment(child.data, depth + 1, out)
    }
  }
}

async function tryJsonEndpoint(canonicalUrl: string): Promise<RedditResult> {
  // Strip trailing slash before adding .json
  const jsonUrl = canonicalUrl.replace(/\/$/, '') + '.json?raw_json=1'
  const fail = (error: string, bytes = 0): RedditResult => ({
    ok: false,
    content: '',
    bytes,
    canonicalUrl,
    finalUrl: jsonUrl,
    method: 'reddit-json',
    error,
  })
  try {
    const response = await fetch(jsonUrl, {
      headers: { 'User-Agent': CHROME_UA, Accept: 'application/json' },
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) return fail(`HTTP ${response.status}`)
    const text = await response.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return fail('Non-JSON response (likely block page)', text.length)
    }
    const title = extractRedditTitle(parsed)
    return {
      ok: true,
      content: formatRedditJson(parsed),
      bytes: text.length,
      canonicalUrl,
      finalUrl: jsonUrl,
      method: 'reddit-json',
      title,
    }
  } catch (err) {
    return fail((err as Error).message)
  }
}

function extractRedditTitle(data: unknown): string | undefined {
  if (!Array.isArray(data) || data.length < 1) return undefined
  const post = (data[0] as { data?: { children?: Array<{ data?: RedditPost }> } })?.data
    ?.children?.[0]?.data
  return post?.title
}

function htmlToText(html: string): string {
  return (
    html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      // Quote-aware tag strip: a `>` inside an attribute value (e.g. shreddit's
      // Tailwind `class="[&>:first-child]:h-full"`) must not end the tag early,
      // or the tag's `">` tail leaks into the text.
      .replace(/<[^>"']*(?:"[^"]*"[^>"']*|'[^']*'[^>"']*)*>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim()
  )
}

function extractHtmlTitle(html: string): string | undefined {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  if (!m) return undefined
  return m[1].replace(/\s*[:|—-]\s*reddit$/i, '').trim() || undefined
}

/** Below this, a scraped Reddit page is treated as nav-chrome-only (no content). */
const MIN_CONTENT_CHARS = 200

/**
 * Depth-aware extraction of the element bearing id="main-content" — shreddit's
 * (new-reddit SSR) landmark wrapping the post and comment tree. Returns that
 * element's HTML, so the site header, footer, and "more posts" rail are left
 * behind. Returns null when the page has no such landmark (e.g. old.reddit's
 * classic markup), so the caller can fall back to the whole body.
 */
function extractMainContent(html: string): string | null {
  const open = html.match(/<(\w+)[^>]*\bid=["']main-content["']/i)
  if (!open || open.index === undefined) return null
  const tag = open[1]
  // Match the whole tag through its closing `>` so the returned region ends
  // after `</tag>` rather than mid-tag (which would leak `</tag` as text).
  const re = new RegExp(`</?${tag}\\b[^>]*>`, 'gi')
  re.lastIndex = open.index + open[0].length
  let depth = 1
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    if (m[0][1] === '/') {
      depth--
      if (depth === 0) return html.slice(open.index, re.lastIndex)
    } else {
      depth++
    }
  }
  return html.slice(open.index)
}

/**
 * Shreddit renders Tailwind arbitrary-variant class names (e.g.
 * `[&>:first-child]:h-full`) that survive tag-stripping and leak into the text.
 * Drop those tokens and the bare sizing utilities that trail them.
 */
function stripClassGarbage(text: string): string {
  return text
    .replace(/\S*(?:\[&|\]:|:first-child\]|rounded-\[inherit\])\S*/g, ' ')
    .replace(/\b(?:h-full|w-full|max-h-full|overflow-hidden)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Turn a scraped Reddit HTML page into readable text: prefer the #main-content
 * region (post + comments only), fall back to the whole document, then strip
 * shreddit's class-name garbage. Used by the old.reddit / FeedFetcher methods.
 */
export function extractRedditPageText(html: string): string {
  return stripClassGarbage(htmlToText(extractMainContent(html) ?? html))
}

async function tryOldReddit(canonicalUrl: string): Promise<RedditResult> {
  let oldUrl: string
  try {
    const u = new URL(canonicalUrl)
    u.host = 'old.reddit.com'
    oldUrl = u.toString()
  } catch {
    return {
      ok: false,
      content: '',
      bytes: 0,
      canonicalUrl,
      finalUrl: canonicalUrl,
      method: 'reddit-old',
      error: 'Invalid URL',
    }
  }
  const fail = (error: string): RedditResult => ({
    ok: false,
    content: '',
    bytes: 0,
    canonicalUrl,
    finalUrl: oldUrl,
    method: 'reddit-old',
    error,
  })
  try {
    const response = await fetch(oldUrl, {
      headers: { 'User-Agent': CHROME_UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) return fail(`HTTP ${response.status}`)
    const html = await response.text()
    if (looksBlocked(response.status, html)) return fail('blocked or empty response')
    const text = extractRedditPageText(html).slice(0, MAX_OUTPUT_BYTES)
    if (text.length < MIN_CONTENT_CHARS) return fail('nav chrome only, no content')
    return {
      ok: true,
      content: text,
      bytes: html.length,
      canonicalUrl,
      finalUrl: oldUrl,
      method: 'reddit-old',
      title: extractHtmlTitle(html),
    }
  } catch (err) {
    return fail((err as Error).message)
  }
}

export async function tryFeedFetcher(canonicalUrl: string): Promise<RedditResult> {
  const fail = (error: string): RedditResult => ({
    ok: false,
    content: '',
    bytes: 0,
    canonicalUrl,
    finalUrl: canonicalUrl,
    method: 'reddit-feedfetcher',
    error,
  })
  try {
    const response = await fetch(canonicalUrl, {
      headers: { 'User-Agent': FEEDFETCHER_UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    })
    if (!response.ok) return fail(`HTTP ${response.status}`)
    const html = await response.text()
    if (looksBlocked(response.status, html)) return fail('blocked or empty response')
    const text = extractRedditPageText(html).slice(0, MAX_OUTPUT_BYTES)
    if (text.length < MIN_CONTENT_CHARS) return fail('nav chrome only, no content')
    return {
      ok: true,
      content: text,
      bytes: html.length,
      canonicalUrl,
      finalUrl: canonicalUrl,
      method: 'reddit-feedfetcher',
      title: extractHtmlTitle(html),
    }
  } catch (err) {
    return fail((err as Error).message)
  }
}

/**
 * Reddit serves a login/interstitial wall — title "Welcome to Reddit", ~190KB
 * of `theme-beta` HTML — to requests it decides look like a scraper, and 403s
 * others. Detect the wall (and empty bodies) so the strategy chain falls
 * through to another method instead of saving the wall as if it were content.
 * Keyed on the wall's <title> and status, NOT on markers like "theme-beta" or
 * "log in" that also appear on real post pages.
 */
export function looksBlocked(status: number, body: string): boolean {
  if (status === 403 || status === 429) return true
  if (body.trim().length < 200) return true
  const title = (body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').trim()
  if (/^Welcome to Reddit/i.test(title)) return true
  if (/^Reddit - Prove your humanity/i.test(title)) return true
  if (/blocked by network security|whoa there, pardner/i.test(body.slice(0, 4000))) return true
  return false
}

/** Decode the XML-escaped HTML that Reddit puts inside RSS <content>. */
function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/**
 * Parse Reddit's per-post Atom feed (<post>.rss) into post + comments.
 * The feed's first <entry> is the post (its <content> is the selftext); the
 * rest are comments, titled "/u/<author> on <post>". Output matches the shape
 * the JSON path produced: `# title` / `r/sub` / selftext / `## Comments`.
 */
export function parseRedditRss(xml: string): { title?: string; content: string } {
  const feedTitleRaw = decodeXmlEntities(
    (xml.match(/<feed[\s\S]*?<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').trim(),
  )
  const sub = xml.match(/<category[^>]*label=["']r\/([^"']+)["']/i)?.[1] ?? ''
  // Reddit's feed title is "<post title> : <subreddit>".
  const postTitle =
    (sub
      ? feedTitleRaw.replace(new RegExp('\\s*:\\s*' + sub + '\\s*$', 'i'), '')
      : feedTitleRaw
    ).trim() || feedTitleRaw

  const entries = xml
    .split(/<entry\b/i)
    .slice(1)
    .map((e) => e.split(/<\/entry>/i)[0])
  const lines: string[] = [`# ${postTitle || '(untitled)'}`]
  if (sub) lines.push(`r/${sub}`)
  lines.push('')

  const comments: string[] = []
  for (const chunk of entries) {
    const author = decodeXmlEntities(
      (chunk.match(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>/i)?.[1] ?? '').trim(),
    )
    const eTitle = decodeXmlEntities(
      (chunk.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').trim(),
    )
    const rawContent = chunk.match(/<content[^>]*>([\s\S]*?)<\/content>/i)?.[1] ?? ''
    const body = htmlToText(decodeXmlEntities(rawContent)).trim()
    if (!body) continue
    // Comment titles are "/u/<author> on <post>"; the post entry's title is the post title.
    const isComment = /^\/u\//i.test(eTitle) && / on /i.test(eTitle)
    if (isComment) {
      comments.push(`[${author || 'u/?'}]\n${body}`)
    } else {
      lines.push(body, '')
    }
  }

  if (comments.length) {
    lines.push('## Comments', '')
    lines.push(...comments.slice(0, MAX_TOP_COMMENTS))
  }

  let out = lines.join('\n').trim()
  if (out.length > MAX_OUTPUT_BYTES) out = out.slice(0, MAX_OUTPUT_BYTES) + '\n\n…(truncated)'
  return { title: postTitle || undefined, content: out }
}

export async function tryRssFeed(canonicalUrl: string): Promise<RedditResult> {
  const rssUrl = canonicalUrl.replace(/\/$/, '') + '.rss'
  const fail = (error: string, bytes = 0): RedditResult => ({
    ok: false,
    content: '',
    bytes,
    canonicalUrl,
    finalUrl: rssUrl,
    method: 'reddit-rss',
    error,
  })
  try {
    const response = await fetch(rssUrl, {
      headers: {
        'User-Agent': FEEDFETCHER_UA,
        Accept: 'application/atom+xml, application/rss+xml, application/xml',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    })
    const text = await response.text()
    // Reddit returns a structurally-valid Atom feed titled "<sub>: page not
    // found" with an HTTP 404 for a post it can't resolve. Guard on status like
    // the other methods do, so that placeholder feed isn't parsed and returned
    // as if it were real content (looksBlocked only catches 403/429, not 404).
    if (!response.ok) return fail(`HTTP ${response.status}`, text.length)
    if (looksBlocked(response.status, text))
      return fail(`blocked (HTTP ${response.status})`, text.length)
    if (!/<feed|<rss/i.test(text.slice(0, 300))) return fail('Non-feed response', text.length)
    const { title, content } = parseRedditRss(text)
    if (content.trim().length < 20) return fail('Empty feed content', text.length)
    return {
      ok: true,
      content,
      bytes: text.length,
      canonicalUrl,
      finalUrl: rssUrl,
      method: 'reddit-rss',
      title,
    }
  } catch (err) {
    return fail((err as Error).message)
  }
}

const LISTING_RE = /^\/r\/([^/]+)(?:\/(?:hot|new|top|rising|controversial))?\/?$/
const POST_RE = /^\/r\/([^/]+)\/comments\//

/** What a reddit URL maps to on Redlib, or null if this tier doesn't handle it. */
export function redlibTarget(
  canonical: string,
): { kind: 'post' | 'listing'; path: string; subreddit: string } | null {
  let u: URL
  try {
    u = new URL(canonical)
  } catch {
    return null
  }
  const post = u.pathname.match(POST_RE)
  if (post) return { kind: 'post', path: u.pathname, subreddit: post[1] }
  const listing = u.pathname.match(LISTING_RE)
  if (listing) return { kind: 'listing', path: u.pathname + u.search, subreddit: listing[1] }
  return null
}

const SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
const POST_ID_RE = /^\/r\/([^/]+)\/comments\/([a-z0-9]+)(?:\/([^/]*))?(\/.*)?$/i

/** A cookie-carrying fetcher for one shreddit fetch, solving Reddit's JS challenge on the way. */
function shredditSession() {
  const jar = new Map<string, string>()
  async function get(url: string): Promise<{ status: number; html: string; location: string }> {
    const response = await fetch(url, {
      headers: {
        'User-Agent': SAFARI_UA,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    })
    for (const c of response.headers.getSetCookie()) {
      const pair = c.split(';')[0]
      const eq = pair.indexOf('=')
      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1))
    }
    const location = response.headers.get('location') ?? ''
    return { status: response.status, html: await response.text(), location }
  }
  /** GET, passing Reddit's JS challenge if it answers with one. */
  async function page(url: string) {
    const first = await get(url)
    const solved = first.status === 200 ? solveChallenge(first.html, url) : null
    return solved ? get(solved) : first
  }
  return { page }
}

/**
 * Reddit serves a post's content only on its canonical slug URL
 * (/r/<sub>/comments/<id>/<slug>/); the bare /comments/<id>/ form gets an empty
 * shell. /comments/<id>/ without the subreddit redirects to the slug URL, so
 * that's how a missing slug is found. Comment permalinks (…/comment/<cid>/ or
 * …/<slug>/<cid>/) get the shell too, so they map to their post's page.
 */
async function postPath(
  session: ReturnType<typeof shredditSession>,
  path: string,
): Promise<string> {
  const m = path.match(POST_ID_RE)
  if (!m) return path
  if (m[3] && m[3] !== 'comment') return `/r/${m[1]}/comments/${m[2]}/${m[3]}/`
  const r = await session.page(`https://www.reddit.com/comments/${m[2]}/`)
  const slugged = new URL(r.location || '/', 'https://www.reddit.com').pathname.match(POST_ID_RE)
  if (!slugged?.[3] || slugged[3] === 'comment') throw new Error('could not resolve the post slug')
  return `/r/${slugged[1]}/comments/${slugged[2]}/${slugged[3]}/`
}

/**
 * Fetch Reddit's own server-rendered page (posts and subreddit listings) as a
 * logged-out browser would: solve the JS challenge, and use the slug URL for
 * posts. A post page renders the post and its first page of comments; a
 * listing renders a few posts, plus one "more posts" partial is fetched.
 * Anything without the expected content falls through to the next tier.
 */
export async function tryShreddit(canonical: string): Promise<RedditResult> {
  const target = redlibTarget(canonical)
  let redditUrl = toRedditCanonical(canonical, target)
  const fail = (error: string): RedditResult => ({
    ok: false,
    content: '',
    bytes: 0,
    canonicalUrl: redditUrl,
    finalUrl: redditUrl,
    method: 'reddit-shreddit',
    error,
  })
  if (!target) return fail('not a post or subreddit listing')
  try {
    const session = shredditSession()
    if (target.kind === 'post') {
      redditUrl = `https://www.reddit.com${await postPath(session, target.path)}`
      const r = await session.page(redditUrl)
      if (r.status !== 200) return fail(`HTTP ${r.status}`)
      const parsed = parseShredditPost(r.html)
      if (!parsed) return fail('page had no post (logged-out shell or challenge)')
      return {
        ok: true,
        content: parsed.content,
        bytes: r.html.length,
        canonicalUrl: redditUrl,
        finalUrl: redditUrl,
        method: 'reddit-shreddit',
        title: parsed.title,
      }
    }
    const r = await session.page(redditUrl)
    if (r.status !== 200) return fail(`HTTP ${r.status}`)
    const posts = shredditListingPosts(r.html)
    if (posts.length === 0) return fail('page had no posts')
    const more = shredditMorePostsUrl(r.html)
    if (more) {
      try {
        const next = await session.page(more)
        if (next.status === 200) posts.push(...shredditListingPosts(next.html))
      } catch {
        // The first page alone is still a result.
      }
    }
    const title = `r/${target.subreddit}`
    const content = [`# ${title}`, '', ...posts].join('\n')
    return {
      ok: true,
      content,
      bytes: r.html.length,
      canonicalUrl: redditUrl,
      finalUrl: redditUrl,
      method: 'reddit-shreddit',
      title,
    }
  } catch (err) {
    return fail((err as Error).message)
  }
}

/** The www.reddit.com form of a URL (keeping the path + query Redlib was asked for). */
function toRedditCanonical(url: string, target: { path: string } | null): string {
  try {
    const u = new URL(url)
    return `https://www.reddit.com${target?.path ?? u.pathname + u.search}`
  } catch {
    return url
  }
}

/**
 * Fetch via a self-hosted Redlib instance (WEBFETCH_REDLIB_URL): full nested comment
 * threads and subreddit listings. Redlib passes Reddit's status through and 5xxs when
 * Reddit blocks it, so anything but a 200 page with the expected landmark is a failure
 * and the chain falls through. Output and URLs reference reddit.com, never Redlib.
 */
export async function tryRedlib(base: string, canonical: string): Promise<RedditResult> {
  const target = redlibTarget(canonical)
  const redditUrl = toRedditCanonical(canonical, target)
  const fail = (error: string): RedditResult => ({
    ok: false,
    content: '',
    bytes: 0,
    canonicalUrl: redditUrl,
    finalUrl: redditUrl,
    method: 'reddit-redlib',
    error,
  })
  if (!target) return fail('not a post or subreddit listing')
  let status: number
  let html: string
  try {
    const response = await fetch(base.replace(/\/+$/, '') + target.path, {
      signal: AbortSignal.timeout(15000),
    })
    status = response.status
    html = await response.text()
  } catch (err) {
    return fail(`Redlib request failed: ${(err as Error).message}`)
  }
  if (status !== 200) return fail(`Redlib HTTP ${status}`)
  const parsed =
    target.kind === 'post' ? parseRedlibPost(html) : parseRedlibListing(html, target.subreddit)
  if (!parsed) return fail(`Redlib page had no ${target.kind}`)
  return {
    ok: true,
    content: parsed.content,
    bytes: parsed.content.length,
    canonicalUrl: redditUrl,
    finalUrl: redditUrl,
    method: 'reddit-redlib',
    title: parsed.title,
  }
}

/**
 * Fetch a Reddit URL. Reddit's own server-rendered page goes first (tryShreddit).
 * When WEBFETCH_REDLIB_URL is set, a self-hosted Redlib instance is next: full nested
 * comment threads and subreddit listings. Reddit walls
 * the Chrome-UA .json/old.reddit endpoints, so the primary fallback path for a post is
 * its Atom feed fetched with the Google FeedFetcher UA (structured post + comments,
 * and less aggressively blocked). The scrape methods remain as ordered fallbacks after
 * that. Every method is guarded by looksBlocked so a wall response falls through
 * instead of being returned. Resolves /s/<id> share links to canonical URLs first.
 */
export async function fetchReddit(url: string): Promise<RedditResult> {
  const resolved = await resolveCanonicalUrl(url)
  const canonical = toCanonicalPath(resolved) ?? resolved
  const isPost = toCanonicalPath(resolved) !== null

  const attempts: Array<() => Promise<RedditResult>> = []
  attempts.push(() => tryShreddit(canonical)) // Reddit's own SSR page: post + first comments
  const redlib = process.env.WEBFETCH_REDLIB_URL
  if (redlib) attempts.push(() => tryRedlib(redlib, canonical)) // full threads + listings
  if (isPost) {
    attempts.push(() => tryRssFeed(canonical)) // reliable now: RSS + Google feed UA
    attempts.push(() => tryJsonEndpoint(canonical)) // structured, if Reddit ever un-walls it
  }
  attempts.push(() => tryOldReddit(canonical))
  attempts.push(() => tryFeedFetcher(canonical))

  let last: RedditResult | null = null
  for (const attempt of attempts) {
    const result = await attempt()
    if (result.ok) return result
    last = result
  }
  return (
    last ?? {
      ok: false,
      content: '',
      bytes: 0,
      canonicalUrl: canonical,
      finalUrl: canonical,
      method: 'reddit',
      error: 'all strategies failed',
    }
  )
}
