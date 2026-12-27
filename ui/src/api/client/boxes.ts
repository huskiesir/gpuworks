import { getJSON, sendJSON } from "../http";
import type { BoxState, BoxTransition } from "../boxes";

export const boxesApi = {
  /** Whole console snapshot of the edge-box fleet. */
  boxesState: (signal?: AbortSignal) => getJSON<BoxState>("/api/v1/boxes", signal),
  /** Advances the demo one beat: metering, drain completion, scheduling. */
  boxesTick: () => sendJSON<{ ok: boolean }>("POST", "/api/v1/boxes/tick", {}),
  boxesReset: () => sendJSON<{ ok: boolean }>("POST", "/api/v1/boxes/reset", {}),
  boxesInjectRequests: (n: number) => sendJSON<{ ok: boolean }>("POST", "/api/v1/boxes/requests", { n }),
  boxesConfig: (auto_flow: boolean) => sendJSON<{ ok: boolean }>("POST", "/api/v1/boxes/config", { auto_flow }),
  boxShare: (id: string, tenant: string) => sendJSON<BoxTransition>("POST", `/api/v1/boxes/${id}/share`, { tenant }),
  boxRecall: (id: string, tenant: string) => sendJSON<BoxTransition>("POST", `/api/v1/boxes/${id}/recall`, { tenant }),
  boxFinalize: (id: string, tenant: string) => sendJSON<{ ok: boolean }>("POST", `/api/v1/boxes/${id}/finalize`, { tenant }),
  boxDeployPrivate: (id: string, tenant: string, model: string) =>
    sendJSON<BoxTransition>("POST", `/api/v1/boxes/${id}/deploy-private`, { tenant, model }),
};
