package api

import (
	"errors"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"gpuworks.ai/gpuworks/internal/server/boxfleet"
)

// boxFleet is the demo box fleet the console's 算力盒子 page drives. It holds
// its own state; the handlers below decode, call, and map errors to statuses.
var boxFleet = boxfleet.New()

// boxFleetRoutes mounts the edge-box endpoints under /api/v1. Actions reuse
// the compute-node read/operate permissions: the page is a compute resource.
func (a *apiHandlers) boxFleetRoutes(r chi.Router) {
	r.Use(a.managementAuth, tokensWithinScope)
	r.Get("/boxes", a.boxFleetState)
	r.Post("/boxes/tick", a.boxFleetTick)
	r.Post("/boxes/reset", a.boxFleetReset)
	r.Post("/boxes/requests", a.boxFleetRequests)
	r.Post("/boxes/config", a.boxFleetConfig)
	r.Post("/boxes/{id}/share", a.boxFleetShare)
	r.Post("/boxes/{id}/recall", a.boxFleetRecall)
	r.Post("/boxes/{id}/finalize", a.boxFleetFinalize)
	r.Post("/boxes/{id}/deploy-private", a.boxFleetDeployPrivate)
}

type boxTenantBody struct {
	Tenant string `json:"tenant"`
}

type boxDeployBody struct {
	Tenant string `json:"tenant"`
	Model  string `json:"model"`
}

type boxRequestsBody struct {
	N int `json:"n"`
}

type boxConfigBody struct {
	AutoFlow *bool `json:"auto_flow"`
}

func boxFleetErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, boxfleet.ErrNotFound):
		writeErr(w, http.StatusNotFound, err)
	case errors.Is(err, boxfleet.ErrForbidden):
		writeErr(w, http.StatusForbidden, err)
	case errors.Is(err, boxfleet.ErrConflict):
		writeErr(w, http.StatusBadRequest, err)
	default:
		writeErr(w, http.StatusInternalServerError, err)
	}
}

func (a *apiHandlers) boxFleetState(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, boxFleet.State())
}

func (a *apiHandlers) boxFleetTick(w http.ResponseWriter, r *http.Request) {
	events := boxFleet.Tick(time.Now())
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "events": events})
}

func (a *apiHandlers) boxFleetReset(w http.ResponseWriter, r *http.Request) {
	boxFleet.Reset(time.Now())
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *apiHandlers) boxFleetRequests(w http.ResponseWriter, r *http.Request) {
	var req boxRequestsBody
	if !decodeJSONBody(w, r, &req) {
		return
	}
	if err := boxFleet.InjectRequests(req.N); err != nil {
		boxFleetErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *apiHandlers) boxFleetConfig(w http.ResponseWriter, r *http.Request) {
	var req boxConfigBody
	if !decodeJSONBody(w, r, &req) {
		return
	}
	if req.AutoFlow != nil {
		boxFleet.SetAutoFlow(*req.AutoFlow)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *apiHandlers) boxFleetShare(w http.ResponseWriter, r *http.Request) {
	var req boxTenantBody
	if !decodeJSONBody(w, r, &req) {
		return
	}
	tr, err := boxFleet.Share(chi.URLParam(r, "id"), req.Tenant, time.Now())
	if err != nil {
		boxFleetErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, tr)
}

func (a *apiHandlers) boxFleetRecall(w http.ResponseWriter, r *http.Request) {
	var req boxTenantBody
	if !decodeJSONBody(w, r, &req) {
		return
	}
	tr, err := boxFleet.Recall(chi.URLParam(r, "id"), req.Tenant, time.Now())
	if err != nil {
		boxFleetErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, tr)
}

func (a *apiHandlers) boxFleetFinalize(w http.ResponseWriter, r *http.Request) {
	var req boxTenantBody
	if !decodeJSONBody(w, r, &req) {
		return
	}
	if err := boxFleet.FinalizeDrain(chi.URLParam(r, "id"), req.Tenant, time.Now()); err != nil {
		boxFleetErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *apiHandlers) boxFleetDeployPrivate(w http.ResponseWriter, r *http.Request) {
	var req boxDeployBody
	if !decodeJSONBody(w, r, &req) {
		return
	}
	tr, err := boxFleet.DeployPrivate(chi.URLParam(r, "id"), req.Tenant, req.Model, time.Now())
	if err != nil {
		boxFleetErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, tr)
}
