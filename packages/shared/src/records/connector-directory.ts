import remoteMcpDirectoryJson from '../data/remote-mcp-directory.json' with { type: 'json' };

export const DIRECTORY_CATEGORIES = [
  'credentials',
  'productivity',
  'communication',
  'design',
  'code',
  'data',
  'sales',
  'marketing',
  'finance',
  'research',
  'support',
  'ai',
  'other',
] as const;

export type DirectoryCategory = (typeof DIRECTORY_CATEGORIES)[number];

export const INLINE_DIRECTORY_CATEGORIES = [
  'credentials',
  'productivity',
  'communication',
  'design',
  'code',
] as const;

export interface RemoteMcpDirectoryApp {
  id: string;
  name: string;
  description: string;
  url: string;
  domain: string;
  website: string;
  categories: DirectoryCategory[];
  auth: 'oauth' | 'none';
  logoUrl: string | null;
}

export interface ComposioSnapshotToolkit {
  slug: string;
  name: string;
  description: string;
  category: string;
  logo?: string;
  auth?: string[];
  managed?: string[];
  tools: number;
  triggers?: number;
}

export interface ComposioCatalogSnapshot {
  source: string;
  sha256: string;
  fetched: string;
  count: number;
  toolkits: ComposioSnapshotToolkit[];
}

export function directoryKey(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

const CATEGORY_RULES: readonly [DirectoryCategory, RegExp][] = [
  ['credentials', /\b(passwords?|credentials?|secrets?|vaults?|1password|bitwarden|keeper)\b/i],
  [
    'communication',
    /\b(emails?|mail|chat|messag\w*|slack|discord|meetings?|calls?|video|phone|sms|social|calendars?|schedul\w*)\b/i,
  ],
  [
    'design',
    /\b(design|figma|canva|whiteboard|ui|ux|graphic|images?|photos?|media|webflow|wix|framer)\b/i,
  ],
  [
    'code',
    /\b(dev|developer|code|git|github|gitlab|hosting|deploy\w*|cloud|databases?|sql|postgres|redis|monitor\w*|logs?|trac\w*|bugs?|flags?|api|auth|clerk|infra|ci|cd)\b/i,
  ],
  [
    'data',
    /\b(data|analytics?|bi|warehouse|etl|scrap\w*|metrics?|posthog|amplitude|airtable|spreadsheets?|sheets?)\b/i,
  ],
  ['sales', /\b(crm|sales|leads?|deals?|pipeline|hubspot|salesforce|close|attio|outreach)\b/i],
  [
    'marketing',
    /\b(marketing|seo|campaigns?|ads|newsletters?|klaviyo|semrush|mailchimp|content|cms|blogs?|wordpress|sanity|contentful)\b/i,
  ],
  [
    'finance',
    /\b(finance|payments?|banking|bank|invoices?|billing|accounting|tax|spend|stripe|paypal|mercury|ramp|plaid|square|crypto)\b/i,
  ],
  ['research', /\b(research|search|web|wiki|arxiv|papers?|news|knowledge|exa|tavily|deepwiki)\b/i],
  [
    'support',
    /\b(support|helpdesk|tickets?|customer|intercom|zendesk|helpscout|plain|freshdesk)\b/i,
  ],
  ['ai', /\b(ai|llm|ml|models?|agents?|vector|embeddings?|huggingface|openai|anthropic)\b/i],
  [
    'productivity',
    /\b(productiv\w*|project|tasks?|todos?|notes?|docs?|documents?|forms?|automat\w*|zapier|notion|linear|asana|clickup|jira|monday|atlassian|todoist|granola|otter|krisp|fireflies|tldv|jotform)\b/i,
  ],
];

export function normalizeDirectoryCategory(raw: string): DirectoryCategory {
  const input = raw.trim().toLowerCase();
  if (!input) return 'other';
  if ((DIRECTORY_CATEGORIES as readonly string[]).includes(input)) {
    return input as DirectoryCategory;
  }
  for (const [category, pattern] of CATEGORY_RULES) {
    if (pattern.test(input)) return category;
  }
  return 'other';
}

export function normalizeDirectoryCategories(
  raws: readonly string[] | undefined,
): DirectoryCategory[] {
  if (!raws || raws.length === 0) return ['other'];
  const out: DirectoryCategory[] = [];
  const seen = new Set<DirectoryCategory>();
  for (const raw of raws) {
    const category = normalizeDirectoryCategory(raw);
    if (category !== 'other' && !seen.has(category)) {
      seen.add(category);
      out.push(category);
    }
  }
  return out.length > 0 ? out : ['other'];
}

export function composioLogoUrl(slug: string): string {
  return `https://logos.composio.dev/api/${encodeURIComponent(slug)}`;
}

export const FLAGSHIP_APP_ORDER: readonly string[] = [
  'gmail',
  'googlecalendar',
  'googledrive',
  'slack',
  'github',
  'notion',
  'googledocs',
  'googlesheets',
  'outlook',
  'linear',
  'figma',
  'zoom',
  'dropbox',
  'atlassian',
  'jira',
  'stripe',
  'supabase',
  'sentry',
  'cloudflare',
  'vercel',
  'canva',
  'airtable',
  'hubspot',
  'asana',
  'clickup',
  'miro',
  'gitlab',
  'posthog',
  'intercom',
  'zapier',
];

export const REMOTE_MCP_DIRECTORY: readonly RemoteMcpDirectoryApp[] =
  remoteMcpDirectoryJson as readonly RemoteMcpDirectoryApp[];
