export type FlomoCredentials = {
  accessToken: string | null;
  account: string | null;
  password: string | null;
};

export type FlomoFile = {
  id?: number | string;
  type?: string;
  name?: string;
  url?: string;
  thumbnail_url?: string;
  seconds?: number;
};

export type Memo = {
  slug: string;
  creator_id: string;
  content: string;
  tags: string[];
  files: FlomoFile[];
  pin: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  source: string;
  memo_from: string;
};

export const WEB_BASE = 'https://v.flomoapp.com';
export const API_V1 = 'https://flomoapp.com/api/v1';
export const API_V2 = 'https://flomoapp.com/api/v2';

export const v1 = (apiPath: string) => `${API_V1}${apiPath}`;
export const v2 = (apiPath: string) => `${API_V2}${apiPath}`;
