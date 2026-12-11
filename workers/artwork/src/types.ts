export interface ArtworkEnv {
  STEAMGRIDDB_API_KEY?: string;
  VNDB_TOKEN?: string;
  BANGUMI_TOKEN?: string;
  ARTWORK_DISABLED?: string;
}

export type ArtworkSource = "steam" | "steamgriddb" | "vndb" | "bangumi" | "mixed";

export interface ArtworkLookupResult {
  format: 1;
  matched: boolean;
  source?: ArtworkSource;
  confidence?: "exact" | "high";
  title?: string;
  steamAppId?: number;
  sgdbId?: number;
  vndbId?: string;
  bangumiId?: number;
  coverUrl?: string;
  heroUrl?: string;
  logoUrl?: string;
  capsuleUrl?: string;
  cachedAt?: string;
}

export interface ArtworkSearchCandidate {
  id: string;
  source: "steam" | "steamgriddb" | "vndb" | "bangumi";
  title: string;
  subtitle?: string;
  steamAppId?: number;
  sgdbId?: number;
  vndbId?: string;
  bangumiId?: number;
  coverUrl?: string;
  heroUrl?: string;
  logoUrl?: string;
}

export interface ArtworkSearchResponse {
  format: 1;
  query: string;
  results: ArtworkSearchCandidate[];
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
