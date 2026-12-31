import { z } from 'zod'
import { Build, type AvailableArtifact } from '@shared/domain'

export const FEED_URL = 'https://changelogs-live.fivem.net/api/changelog/versions/win32/server'
export const HISTORY_URL = 'https://docs.fivem.net/docs/server-download/?platform=legacy&os=windows'
/** Community-reported problems only. Which builds exist, and which is recommended, always comes from Cfx. */
export const ISSUES_URL = 'https://artifacts.jgscripts.com/jsonv2'
const CHANNELS = ['recommended', 'latest', 'critical', 'optional'] as const
const DOWNLOAD_HOSTS = new Set(['cfx-downloads.akamaized.net', 'runtime.fivem.net'])

export interface CatalogEntry extends Omit<AvailableArtifact, 'issues'> {
  url: string
}

function trustedUrl(text: unknown): string | null {
  if (typeof text !== 'string' || !URL.canParse(text)) return null
  const url = new URL(text)
  return url.protocol === 'https:' && DOWNLOAD_HOSTS.has(url.hostname) && /\.(zip|7z)$/.test(url.pathname) ? url.href : null
}

const Feed = z.record(z.string(), z.unknown())

/** The version feed: authoritative for channels and end-of-support dates, but only has URLs for channel builds. */
export function parseFeed(json: unknown): { entries: CatalogEntry[]; supportEnds: Map<string, string> } {
  const feed = Feed.parse(json)
  const supportEnds = new Map<string, string>()
  const eol = z.record(z.string(), z.string()).safeParse(feed.support_policy_eol)
  // Cfx uses the year 9999 for "no date set".
  if (eol.success) for (const [build, date] of Object.entries(eol.data)) if (!date.startsWith('9999')) supportEnds.set(build, date)

  const entries = new Map<string, CatalogEntry>()
  for (const channel of CHANNELS) {
    const build = Build.safeParse(feed[channel])
    const url = trustedUrl(feed[`${channel}_download`])
    if (!build.success || !url) continue
    const entry = entries.get(build.data) ?? { build: build.data, channels: [], supportEnds: supportEnds.get(build.data) ?? null, url }
    entry.channels.push(channel)
    entries.set(build.data, entry)
  }
  if (!entries.size) throw new Error('The version feed had no usable builds')
  return { entries: [...entries.values()], supportEnds }
}

const HistoryItem = z.object({ subtitle: z.string(), downloadURL: z.string() })
const History = z.object({ props: z.object({ pageProps: z.object({ legacy: z.object({ latest: z.object({ windows: z.array(HistoryItem) }) }) }) }) })

/** Past builds, embedded as JSON in the public download page. */
export function parseHistory(html: string): { build: string; url: string }[] {
  const match = /<script id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s.exec(html)
  if (!match) throw new Error('The download page no longer contains a build list')
  return History.parse(JSON.parse(match[1]!)).props.pageProps.legacy.latest.windows.flatMap((item) => {
    const build = /^build (\d+)$/.exec(item.subtitle)?.[1]
    const url = trustedUrl(item.downloadURL)
    return build && url ? [{ build, url }] : []
  })
}

export interface KnownIssue {
  from: number
  to: number
  reason: string
}
const Issues = z.object({ brokenArtifacts: z.array(z.unknown()) })
const Issue = z.object({ artifact: z.string(), reason: z.string().trim().min(1) })

/** Entries name one build ("8509") or an inclusive range ("10268-10309"). One bad entry does not lose the rest. */
export function parseIssues(json: unknown): KnownIssue[] {
  return Issues.parse(json).brokenArtifacts.flatMap((item) => {
    const issue = Issue.safeParse(item)
    const range = issue.success && /^(\d+)(?:-(\d+))?$/.exec(issue.data.artifact)
    return range ? [{ from: Number(range[1]), to: Number(range[2] ?? range[1]), reason: issue.data.reason }] : []
  })
}

/** Ranges can overlap, so a build may have several. */
export const issuesOf = (build: string, issues: KnownIssue[]): string[] =>
  issues.filter((i) => Number(build) >= i.from && Number(build) <= i.to).map((i) => i.reason)

export function mergeCatalog(feed: ReturnType<typeof parseFeed> | null, history: { build: string; url: string }[]): CatalogEntry[] {
  const all = new Map<string, CatalogEntry>()
  for (const { build, url } of history) all.set(build, { build, url, channels: [], supportEnds: feed?.supportEnds.get(build) ?? null })
  for (const entry of feed?.entries ?? []) all.set(entry.build, entry)
  return [...all.values()].sort((a, b) => Number(b.build) - Number(a.build))
}
