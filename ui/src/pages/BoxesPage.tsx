import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import PageHeader from "../components/PageHeader";
import { Button } from "../components/ui/button";
import { Notice } from "../ui-kit/Notice";
import { Spinner } from "../ui-kit/Spinner";
import { message } from "../ui-kit/feedback";
import { api, type BoxInfo, type BoxLedgerRow, type BoxState, type BoxStep } from "../api";
import "./boxes/boxes.css";

const PROVIDER = "provider";
const TICK_MS = 2500;

function clockOf(ts: number) {
  const d = new Date(ts * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function money(v: number) {
  return "¥" + Math.abs(v).toFixed(2);
}

function num(v: number) {
  return Math.round(v).toLocaleString("en-US");
}

interface Dialog {
  title: string;
  sub: string;
  steps: BoxStep[];
}

/**
 * BoxesPage is the 算力盒子 console page: the service provider's view of the
 * shared inference pool the edge boxes form, and the tenant's view of its own
 * boxes (open to sharing, recall to exclusive, deploy a private model) with
 * the two-way ledger. It is the console surface of the boxfleet demo API.
 */
export default function BoxesPage() {
  const { t } = useTranslation("boxes");
  const [view, setView] = useState<string>(PROVIDER);
  const [state, setState] = useState<BoxState | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const busyRef = useRef(false);

  const reload = useCallback(async () => {
    try {
      const next = await api.boxesState();
      setState(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // The demo clock: one beat meters serving boxes, completes drains and
  // schedules standby boxes. The page then repaints from the snapshot.
  useEffect(() => {
    let stopped = false;
    const beat = async () => {
      if (busyRef.current) return;
      try {
        await api.boxesTick();
      } catch {
        /* a missed beat is harmless: the next one repaints */
      }
      if (!stopped) void reload();
    };
    const id = window.setInterval(beat, TICK_MS);
    return () => {
      stopped = true;
      window.clearInterval(id);
    };
  }, [reload]);

  const run = useCallback(
    async (title: string, sub: string, action: () => Promise<unknown>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      try {
        const res = await action();
        const steps = res && typeof res === "object" && "steps" in res ? (res as { steps?: BoxStep[] }).steps : undefined;
        if (steps && steps.length) setDialog({ title, sub, steps });
        await reload();
      } catch (err) {
        message.error(err instanceof Error ? err.message : t("error.generic"));
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [reload, t],
  );

  if (error && !state) {
    return (
      <div className="eb-page">
        <PageHeader title={t("title")} description={t("description")} />
        <Notice tone="danger" title={t("error.load")} action={<Button variant="secondary" size="sm" onClick={() => void reload()}>{t("btn.retry")}</Button>}>
          {error.message}
        </Notice>
      </div>
    );
  }
  if (!state) return <Spinner label={t("title")} />;

  const tenant = view === PROVIDER ? null : state.tenants.find((x) => x.id === view) ?? null;

  return (
    <div className="eb-page">
      <PageHeader
        title={t("title")}
        description={t("description")}
        extra={
          <div className="flex gap-2">
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void run("", "", () => api.boxesInjectRequests(20))}>
              {t("btn.inject")}
            </Button>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void run("", "", () => api.boxesReset())}>
              {t("btn.reset")}
            </Button>
          </div>
        }
        toolbar={
          <div className="eb-tabs" role="tablist" aria-label={t("view.label")}>
            <button type="button" role="tab" aria-selected={view === PROVIDER} className={`eb-tab${view === PROVIDER ? " on" : ""}`} onClick={() => setView(PROVIDER)}>
              {t("view.provider")}
            </button>
            <span className="eb-tab-sep" aria-hidden="true" />
            {state.tenants.map((x) => (
              <button key={x.id} type="button" role="tab" aria-selected={view === x.id} className={`eb-tab${view === x.id ? " on" : ""}`} onClick={() => setView(x.id)}>
                {x.name}
              </button>
            ))}
          </div>
        }
      />

      {tenant ? (
        <TenantView state={state} tenantId={tenant.id} busy={busy} run={run} />
      ) : (
        <ProviderView state={state} />
      )}

      <p className="eb-note">{t("note.sim", { s: state.config.drain_seconds })}</p>

      {dialog && (
        <div className="eb-mask" role="presentation" onClick={() => setDialog(null)}>
          <div className="eb-dialog" role="dialog" aria-modal="true" aria-label={dialog.title} onClick={(e) => e.stopPropagation()}>
            <div className="eb-dialog-title">{dialog.title}</div>
            <div className="eb-dialog-sub">{dialog.sub}</div>
            <ol className="eb-steps">
              {dialog.steps.map((s, i) => (
                <li key={i} style={{ animationDelay: `${i * 90}ms` }}>
                  <i aria-hidden="true">✓</i>
                  <b>{s.label}</b>
                  <span>{s.detail}</span>
                </li>
              ))}
            </ol>
            <div className="eb-dialog-foot">
              <Button variant="primary" size="sm" onClick={() => setDialog(null)}>{t("btn.close")}</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------------- Provider view ---------------- */

function ProviderView({ state }: { state: BoxState }) {
  const { t } = useTranslation("boxes");
  const cap = state.cap;
  const schedulable = cap.serving + cap.standby;
  const total = Math.max(1, state.boxes.length);
  const pct = (n: number) => `${(n / total) * 100}%`;

  return (
    <>
      <div className="eb-kpis">
        <div className="eb-kpi">
          <div className="eb-kpi-label">{t("kpi.boxes")}</div>
          <div className="eb-kpi-value">{state.boxes.length} 台</div>
          <div className="eb-kpi-sub">{t("kpi.boxesSub", { n: state.tenants.length })}</div>
        </div>
        <div className="eb-kpi">
          <div className="eb-kpi-label">{t("kpi.pool")}</div>
          <div className="eb-kpi-value">{schedulable} 台</div>
          <div className="eb-kpi-sub">{t("kpi.poolSub", { serving: cap.serving, standby: cap.standby })}</div>
        </div>
        <div className="eb-kpi">
          <div className="eb-kpi-label">{t("kpi.models")}</div>
          <div className="eb-kpi-value">{state.models.length} 个</div>
          <div className="eb-kpi-sub">{t("kpi.modelsSub")}</div>
        </div>
        <div className="eb-kpi">
          <div className="eb-kpi-label">{t("kpi.tokens")}</div>
          <div className="eb-kpi-value">{num(state.pool.tokens)}</div>
          <div className="eb-kpi-sub">{t("kpi.tokensSub", { v: state.pool.revenue.toFixed(2), n: state.pool.requests_total })}</div>
        </div>
      </div>

      <div className="eb-cols">
        <div className="eb-main">
          <section className="eb-card">
            <div className="eb-card-head">
              <span className="eb-card-title">{t("pool.title")}</span>
              <span className="eb-card-sub">{t("pool.sub")}</span>
            </div>
            <div className="eb-cap-bar" aria-hidden="true">
              <i className="eb-cap-serving" style={{ width: pct(cap.serving) }} />
              <i className="eb-cap-standby" style={{ width: pct(cap.standby) }} />
              <i className="eb-cap-draining" style={{ width: pct(cap.draining) }} />
              <i className="eb-cap-exclusive" style={{ width: pct(cap.exclusive) }} />
            </div>
            <div className="eb-legend">
              <span><i className="eb-cap-serving" />{t("pool.serving")} <b>{cap.serving}</b></span>
              <span><i className="eb-cap-standby" />{t("pool.standby")} <b>{cap.standby}</b></span>
              <span><i className="eb-cap-draining" />{t("pool.draining")} <b>{cap.draining}</b></span>
              <span><i className="eb-cap-exclusive" />{t("pool.exclusive")} <b>{cap.exclusive}</b></span>
            </div>
            <div className="eb-models">
              {state.models.map((m) => (
                <div key={m.key} className="eb-model">
                  <div className="eb-model-name">{m.label}</div>
                  <div className="eb-model-meta">{t("pool.price", { p: m.price.toFixed(1) })} · {t("pool.tokens", { n: num(m.tokens), v: m.revenue.toFixed(2) })}</div>
                  <div className="eb-chips">
                    {m.boxes.length ? m.boxes.map((id) => <span key={id} className="eb-chip">{id}</span>) : <span className="eb-card-sub">{t("pool.noBox")}</span>}
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section className="eb-card">
            <div className="eb-card-head">
              <span className="eb-card-title">{t("boxes.title")}</span>
              <span className="eb-card-sub">{t("boxes.sub")}</span>
            </div>
            <div style={{ overflowX: "auto" }}>
              <table className="eb-table">
                <thead>
                  <tr>
                    <th>{t("col.box")}</th>
                    <th>{t("col.tenant")}</th>
                    <th>{t("col.site")}</th>
                    <th>{t("col.hw")}</th>
                    <th>{t("col.mode")}</th>
                    <th>{t("col.model")}</th>
                    <th className="num">{t("col.cardHours")}</th>
                    <th>{t("col.note")}</th>
                  </tr>
                </thead>
                <tbody>
                  {state.boxes.map((b) => (
                    <tr key={b.id}>
                      <td><span className="eb-id">{b.id}</span></td>
                      <td>{b.tenant_name}</td>
                      <td>{b.site}</td>
                      <td>{b.gpu} × {b.gpus} <span className="eb-muted">({b.vram})</span></td>
                      <td><ModeTag mode={b.mode} /></td>
                      <td>{b.mode === "exclusive" ? <span className="eb-muted">{b.private_model ? t("boxes.privateModel", { m: b.private_model }) : "—"}</span> : b.pool_model ? <code>{b.pool_model}</code> : "—"}</td>
                      <td className="num">{b.total_card_hours.toFixed(2)}</td>
                      <td className="eb-muted">{b.mode === "exclusive" ? t("boxes.private") : b.mode === "draining" ? t("boxes.drainingNote", { s: Math.ceil(b.drain_left) }) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="eb-card">
            <div className="eb-card-head">
              <span className="eb-card-title">{t("ledger.title")}</span>
              <span className="eb-card-sub">{t("ledger.sub", { p: state.config.card_hour_cny.toFixed(1) })}</span>
            </div>
            <div style={{ overflowX: "auto" }}>
              <table className="eb-table">
                <thead>
                  <tr>
                    <th>{t("ledger.tenant")}</th>
                    <th className="num">{t("ledger.cardHours")}</th>
                    <th className="num">{t("ledger.credit")}</th>
                    <th className="num">{t("ledger.consume")}</th>
                    <th className="num">{t("ledger.net")}</th>
                  </tr>
                </thead>
                <tbody>
                  {state.summary.map((s) => (
                    <tr key={s.tenant_id}>
                      <td>{s.tenant_name}</td>
                      <td className="num">{s.card_hours.toFixed(2)}</td>
                      <td className="num eb-up">+{money(s.credit)}</td>
                      <td className="num">−{money(s.consume)}</td>
                      <td className={`num ${s.net >= 0 ? "eb-net-pos" : "eb-net-neg"}`}>{s.net >= 0 ? "+" : "−"}{money(s.net)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>

        <div className="eb-side">
          <RequestsCard state={state} />
          <EventsCard state={state} />
        </div>
      </div>
    </>
  );
}

/* ---------------- Tenant view ---------------- */

function TenantView({
  state,
  tenantId,
  busy,
  run,
}: {
  state: BoxState;
  tenantId: string;
  busy: boolean;
  run: (title: string, sub: string, action: () => Promise<unknown>) => Promise<void>;
}) {
  const { t } = useTranslation("boxes");
  const summary = state.summary.find((s) => s.tenant_id === tenantId);
  const mine = useMemo(() => state.boxes.filter((b) => b.tenant_id === tenantId), [state.boxes, tenantId]);
  const ledger = useMemo(() => state.ledger.filter((l) => l.tenant_id === tenantId).slice(0, 18), [state.ledger, tenantId]);
  const shared = mine.filter((b) => b.mode === "shared_serving" || b.mode === "shared_standby" || b.mode === "draining").length;
  const tname = state.tenants.find((x) => x.id === tenantId)?.name ?? tenantId;

  const share = (b: BoxInfo) =>
    run(t("dialog.share.title", { id: b.id }), t("dialog.share.sub"), () => api.boxShare(b.id, tenantId));
  const recall = (b: BoxInfo) =>
    run(t("dialog.recall.title", { id: b.id }), t("dialog.recall.sub"), () => api.boxRecall(b.id, tenantId));
  const finalize = (b: BoxInfo) => api.boxFinalize(b.id, tenantId);
  const deploy = (b: BoxInfo) =>
    run(t("dialog.deploy.title", { id: b.id }), t("dialog.deploy.sub"), () => api.boxDeployPrivate(b.id, tenantId, "qwen3-8b · 私有客服模型"));

  return (
    <>
      <div className="eb-kpis">
        <div className="eb-kpi">
          <div className="eb-kpi-label">{t("kpi.mine")}</div>
          <div className="eb-kpi-value">{mine.length} 台</div>
          <div className="eb-kpi-sub">{tname}</div>
        </div>
        <div className="eb-kpi">
          <div className="eb-kpi-label">{t("kpi.shared")}</div>
          <div className="eb-kpi-value">{shared} 台</div>
          <div className="eb-kpi-sub">{t("kpi.sharedSub")}</div>
        </div>
        <div className="eb-kpi">
          <div className="eb-kpi-label">{t("kpi.credit")}</div>
          <div className="eb-kpi-value eb-up">+{money(summary?.credit ?? 0)}</div>
          <div className="eb-kpi-sub">{t("kpi.creditSub", { ch: (summary?.card_hours ?? 0).toFixed(2) })}</div>
        </div>
        <div className="eb-kpi">
          <div className="eb-kpi-label">{t("kpi.consume")}</div>
          <div className="eb-kpi-value">−{money(summary?.consume ?? 0)}</div>
          <div className="eb-kpi-sub">{t("kpi.consumeSub", { n: num(summary?.consume_tokens ?? 0) })}</div>
        </div>
      </div>

      <div className="eb-cols">
        <div className="eb-main">
          <section className="eb-card">
            <div className="eb-card-head">
              <span className="eb-card-title">{t("tenant.boxes")}</span>
              <span className="eb-card-sub">{t("tenant.boxesSub")}</span>
            </div>
            <div className="eb-boxes">
              {mine.map((b) => {
                const exclusive = b.mode === "exclusive";
                const draining = b.mode === "draining";
                const pctLeft = draining ? Math.min(100, Math.max(0, (b.drain_left / Math.max(0.1, state.config.drain_seconds)) * 100)) : 0;
                return (
                  <div key={b.id} className="eb-box">
                    <div className="eb-box-top">
                      <span className="eb-box-name">{b.id}</span>
                      <ModeTag mode={b.mode} />
                    </div>
                    <div className="eb-box-spec">{b.site} · {b.gpu} × {b.gpus} · {b.vram}</div>
                    <div className="eb-box-model">
                      {exclusive
                        ? b.private_model
                          ? <><span>{t("model.privateLabel")}</span> {b.private_model}</>
                          : <span>{t("model.idle")}</span>
                        : b.pool_model
                          ? <><span>{t("model.poolLabel")}</span> {b.pool_model}</>
                          : <span>{t("model.waiting")}</span>}
                    </div>
                    {draining && (
                      <div className="eb-drain">
                        <div className="eb-small" style={{ color: "#b45309" }}>
                          {b.drain_left > 0 ? t("drain.left", { s: Math.ceil(b.drain_left) }) : t("drain.almost")}
                        </div>
                        <div className="eb-drain-bar"><b style={{ width: `${100 - pctLeft}%` }} /></div>
                      </div>
                    )}
                    <div className="eb-box-actions">
                      {exclusive && (
                        <>
                          <button type="button" className="eb-btn primary" disabled={busy} onClick={() => void share(b)}>{t("act.share")}</button>
                          {!b.private_model && (
                            <button type="button" className="eb-btn" disabled={busy} onClick={() => void deploy(b)}>{t("act.deploy")}</button>
                          )}
                        </>
                      )}
                      {(b.mode === "shared_standby" || b.mode === "shared_serving") && (
                        <button type="button" className="eb-btn" disabled={busy} onClick={() => void recall(b)}>{t("act.recall")}</button>
                      )}
                      {draining && (
                        <button type="button" className="eb-btn" disabled={busy} onClick={() => void run("", "", () => finalize(b))}>{t("act.finalize")}</button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="eb-card">
            <div className="eb-card-head">
              <span className="eb-card-title">{t("tenant.ledger")}</span>
              <span className="eb-card-sub">{t("tenant.ledgerSub")}</span>
            </div>
            <div style={{ overflowX: "auto" }}>
              <table className="eb-table">
                <thead>
                  <tr>
                    <th>{t("ledger.col.time")}</th>
                    <th>{t("ledger.col.kind")}</th>
                    <th>{t("ledger.col.note")}</th>
                    <th className="num">{t("ledger.col.amount")}</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.length === 0 && (
                    <tr><td colSpan={4} className="eb-empty">{t("ledger.empty")}</td></tr>
                  )}
                  {ledger.map((l) => <LedgerLine key={l.id} row={l} />)}
                </tbody>
              </table>
            </div>
          </section>
        </div>

        <div className="eb-side">
          <div className="eb-card">
            <div className="eb-card-head">
              <span className="eb-card-title">{t("tenant.netTitle")}</span>
            </div>
            <div className="eb-kpi-value" style={{ color: (summary?.net ?? 0) >= 0 ? "#16a34a" : "#dc2626" }}>
              {(summary?.net ?? 0) >= 0 ? "+" : "−"}{money(summary?.net ?? 0)}
            </div>
            <div className="eb-kpi-sub">{t("tenant.netSub")}</div>
          </div>
          <EventsCard state={state} />
        </div>
      </div>
    </>
  );
}

function LedgerLine({ row }: { row: BoxLedgerRow }) {
  const { t } = useTranslation("boxes");
  const pos = row.amount >= 0;
  return (
    <tr>
      <td className="eb-muted">{clockOf(row.ts)}</td>
      <td>{row.kind === "credit" ? t("ledger.kind.credit") : t("ledger.kind.consume")}</td>
      <td>{row.note}</td>
      <td className={`num ${pos ? "eb-up" : "eb-down"}`}>{pos ? "+" : "−"}¥{Math.abs(row.amount).toFixed(3)}</td>
    </tr>
  );
}

function ModeTag({ mode }: { mode: string }) {
  const { t } = useTranslation("boxes");
  const cls = mode === "shared_serving" ? "serving" : mode === "shared_standby" ? "standby" : mode === "draining" ? "draining" : "exclusive";
  return <span className={`eb-tag ${cls}`}>{t(`mode.${mode}`, { defaultValue: mode })}</span>;
}

function RequestsCard({ state }: { state: BoxState }) {
  const { t } = useTranslation("boxes");
  return (
    <section className="eb-card">
      <div className="eb-card-head">
        <span className="eb-card-title">{t("requests.title")}</span>
        <span className="eb-card-sub">{t("requests.sub")}</span>
      </div>
      <div className="eb-feed">
        {state.requests.length === 0 && <div className="eb-empty">{t("requests.empty")}</div>}
        {state.requests.map((r) => (
          <div key={r.id} className="eb-feed-row">
            <div className="r">
              <span>{clockOf(r.ts)} · {r.model_label}</span>
              <span>{r.latency_ms} ms</span>
            </div>
            <div className="m">{r.consumer === "direct" ? t("requests.direct") : r.consumer_name} · {num(r.tokens)} tokens · ¥{r.amount.toFixed(3)}</div>
            <div className="t">{t("requests.via", { box: r.box_id })}</div>
          </div>
        ))}
      </div>
    </section>
  );
}

function EventsCard({ state }: { state: BoxState }) {
  const { t } = useTranslation("boxes");
  return (
    <section className="eb-card">
      <div className="eb-card-head">
        <span className="eb-card-title">{t("events.title")}</span>
      </div>
      <div className="eb-feed">
        {state.events.map((e) => (
          <div key={e.id} className={`eb-ev ${e.level}`}>
            <span className="eb-ev-dot" aria-hidden="true" />
            <span>{e.text}</span>
            <span className="eb-ev-time" style={{ marginLeft: "auto" }}>{clockOf(e.ts)}</span>
          </div>
        ))}
      </div>
      <div className="eb-note">{t("events.note")}</div>
    </section>
  );
}
