/** An edge compute box as GET /api/v1/boxes answers it (boxfleet). */
export interface BoxInfo {
  id: string;
  tenant_id: string;
  tenant_name: string;
  site: string;
  gpu: string;
  gpus: number;
  vram: string;
  /** exclusive | shared_standby | shared_serving | draining */
  mode: string;
  private_model: string | null;
  pool_model: string | null;
  total_card_hours: number;
  today_tokens: number;
  drain_left: number;
}

export interface BoxTenant {
  id: string;
  name: string;
}

export interface BoxStep {
  label: string;
  detail: string;
}

export interface BoxTransition {
  ok: boolean;
  steps: BoxStep[];
}

export interface BoxLedgerRow {
  id: number;
  ts: number;
  tenant_id: string;
  tenant_name: string;
  box_id: string | null;
  kind: "credit" | "consume";
  qty: number;
  unit: string;
  amount: number;
  note: string;
}

export interface BoxRequestRow {
  id: number;
  ts: number;
  model: string;
  model_label: string;
  box_id: string;
  tokens: number;
  consumer: string;
  consumer_name: string;
  amount: number;
  latency_ms: number;
}

export interface BoxEventRow {
  id: number;
  ts: number;
  level: string;
  text: string;
}

export interface BoxSummary {
  tenant_id: string;
  tenant_name: string;
  card_hours: number;
  credit: number;
  consume_tokens: number;
  consume: number;
  net: number;
}

export interface BoxModelRow {
  key: string;
  label: string;
  price: number;
  boxes: string[];
  tokens: number;
  revenue: number;
}

export interface BoxState {
  now: number;
  tick: number;
  tenants: BoxTenant[];
  boxes: BoxInfo[];
  summary: BoxSummary[];
  models: BoxModelRow[];
  ledger: BoxLedgerRow[];
  requests: BoxRequestRow[];
  events: BoxEventRow[];
  cap: { serving: number; standby: number; exclusive: number; draining: number };
  pool: { revenue: number; tokens: number; requests_total: number };
  config: { card_hour_cny: number; drain_seconds: number; auto_flow: boolean; credit_ch_per_tick: number };
}
