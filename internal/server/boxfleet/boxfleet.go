// Package boxfleet models the edge compute-box fleet a service provider
// operates: boxes sold to tenants that can be held exclusively by their
// tenant (running a private model) or, when the tenant opens them, join the
// provider's shared inference pool. It also keeps the two-way ledger that
// credits shared card-hours against the tenant's own inference spend.
//
// The state is held in memory and seeded with a demo fleet, so the console
// can show the whole flow (share, schedule, recall with drain, metering)
// without a GPU node or a real model behind it. It is the first slice of
// the edge-box-pool proposal (docs/proposals/edge-box-pool.md): the box
// entity and its transitions live here; wiring real nodes and real metering
// comes later.
package boxfleet

import (
	"errors"
	"fmt"
	"math/rand"
	"sort"
	"sync"
	"time"
)

// Box modes: the two states a tenant owns (exclusive) and the pool-side
// states a shared box passes through.
const (
	ModeExclusive     = "exclusive"      // tenant-only, may run a private model
	ModeSharedStandby = "shared_standby" // shared, waiting for the scheduler
	ModeSharedServing = "shared_serving" // shared, carrying a pool model
	ModeDraining      = "draining"       // recall requested, draining in-flight work
)

// Demo constants (shown in the console's metering note).
const (
	CardHourCNY     = 4.0  // one shared card-hour credits ¥4.00 of inference spend
	CreditCHPerTick = 0.06 // one tick of serving credits 0.06 card-hours per box
	DrainSeconds    = 8.0  // recall grace; the console demo compresses 5 minutes to 8s
	RequestsPerBox  = 20   // requests one tick puts through each serving box
	MinTokensPerReq = 700
	MaxTokensPerReq = 2400
)

// Errors the API maps to HTTP statuses.
var (
	ErrNotFound  = errors.New("box not found")
	ErrForbidden = errors.New("box does not belong to this tenant")
	ErrConflict  = errors.New("box state does not allow this action")
)

// Tenant is one customer owning boxes.
type Tenant struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// Box is one compute box sold to a tenant.
type Box struct {
	ID             string  `json:"id"`
	TenantID       string  `json:"tenant_id"`
	TenantName     string  `json:"tenant_name"`
	Site           string  `json:"site"`
	GPU            string  `json:"gpu"`
	GPUs           int     `json:"gpus"`
	VRAM           string  `json:"vram"`
	Mode           string  `json:"mode"`
	PrivateModel   *string `json:"private_model"`
	PoolModel      *string `json:"pool_model"`
	TotalCardHours float64 `json:"total_card_hours"`
	TodayTokens    int64   `json:"today_tokens"`
	DrainLeft      float64 `json:"drain_left"`
	drainUntil     time.Time
	joined         time.Time
}

// Step is one line of the four-step dialog a transition shows.
type Step struct {
	Label  string `json:"label"`
	Detail string `json:"detail"`
}

// Transition is what a tenant action answers: the steps it took.
type Transition struct {
	OK    bool   `json:"ok"`
	Steps []Step `json:"steps"`
}

// LedgerRow is one entry of the two-way ledger: credit for shared
// card-hours, or spend on inference.
type LedgerRow struct {
	ID         int64   `json:"id"`
	TS         float64 `json:"ts"`
	TenantID   string  `json:"tenant_id"`
	TenantName string  `json:"tenant_name"`
	BoxID      *string `json:"box_id"`
	Kind       string  `json:"kind"` // credit | consume
	Qty        float64 `json:"qty"`
	Unit       string  `json:"unit"`
	Amount     float64 `json:"amount"`
	Note       string  `json:"note"`
}

// RequestRow is one inference request served by a shared box.
type RequestRow struct {
	ID           int64   `json:"id"`
	TS           float64 `json:"ts"`
	Model        string  `json:"model"`
	ModelLabel   string  `json:"model_label"`
	BoxID        string  `json:"box_id"`
	Tokens       int     `json:"tokens"`
	Consumer     string  `json:"consumer"` // tenant id or "direct"
	ConsumerName string  `json:"consumer_name"`
	Amount       float64 `json:"amount"`
	LatencyMS    int     `json:"latency_ms"`
}

// EventRow is one line of the activity feed.
type EventRow struct {
	ID    int64   `json:"id"`
	TS    float64 `json:"ts"`
	Level string  `json:"level"` // info | pool | tenant | recall
	Text  string  `json:"text"`
}

// Summary is a tenant's metering position: what sharing credited, what
// inference cost, and the net carried to the next period.
type Summary struct {
	TenantID      string  `json:"tenant_id"`
	TenantName    string  `json:"tenant_name"`
	CardHours     float64 `json:"card_hours"`
	Credit        float64 `json:"credit"`
	ConsumeTokens int64   `json:"consume_tokens"`
	Consume       float64 `json:"consume"`
	Net           float64 `json:"net"`
}

// ModelRow is one model the provider serves from the shared pool, with the
// boxes currently carrying it.
type ModelRow struct {
	Key     string   `json:"key"`
	Label   string   `json:"label"`
	Price   float64  `json:"price"` // ¥ per million tokens
	Boxes   []string `json:"boxes"`
	Tokens  int64    `json:"tokens"`
	Revenue float64  `json:"revenue"`
}

// Pool summarizes all inference traffic the shared pool served.
type Pool struct {
	Revenue       float64 `json:"revenue"`
	Tokens        int64   `json:"tokens"`
	RequestsTotal int64   `json:"requests_total"`
}

// Cap counts boxes by mode bucket.
type Cap struct {
	Serving   int `json:"serving"`
	Standby   int `json:"standby"`
	Exclusive int `json:"exclusive"`
	Draining  int `json:"draining"`
}

// Config carries the metering constants to the console.
type Config struct {
	CardHourCNY   float64 `json:"card_hour_cny"`
	DrainSeconds  float64 `json:"drain_seconds"`
	AutoFlow      bool    `json:"auto_flow"`
	CreditPerTick float64 `json:"credit_ch_per_tick"`
}

// State is the whole console snapshot.
type State struct {
	Now      float64      `json:"now"`
	Tick     int          `json:"tick"`
	Tenants  []Tenant     `json:"tenants"`
	Boxes    []Box        `json:"boxes"`
	Summary  []Summary    `json:"summary"`
	Models   []ModelRow   `json:"models"`
	Ledger   []LedgerRow  `json:"ledger"`
	Requests []RequestRow `json:"requests"`
	Events   []EventRow   `json:"events"`
	Cap      Cap          `json:"cap"`
	Pool     Pool         `json:"pool"`
	Config   Config       `json:"config"`
}

type poolModel struct {
	key, label string
	price      float64
}

var poolModels = []poolModel{
	{"qwen3-32b", "Qwen3-32B", 6.0},
	{"glm-4.5-air", "GLM-4.5-Air", 4.5},
}

func modelLabel(key string) string {
	for _, m := range poolModels {
		if m.key == key {
			return m.label
		}
	}
	return key
}

func modelPrice(key string) float64 {
	for _, m := range poolModels {
		if m.key == key {
			return m.price
		}
	}
	return 6.0
}

// Service holds the fleet state and serializes every transition.
type Service struct {
	mu  sync.Mutex
	rng *rand.Rand

	now      time.Time
	tick     int
	autoFlow bool
	tenants  []Tenant
	boxes    []*Box
	ledger   []*LedgerRow
	reqs     []*RequestRow
	events   []*EventRow
	nextID   int64
}

// New returns a seeded service with a six-box demo fleet.
func New() *Service {
	s := &Service{}
	s.reset(time.Now())
	return s
}

func strp(v string) *string { return &v }

func (s *Service) reset(now time.Time) {
	s.rng = rand.New(rand.NewSource(now.UnixNano()))
	s.now = now
	s.tick = 0
	s.autoFlow = true
	s.nextID = 1
	s.ledger = nil
	s.reqs = nil
	s.events = nil

	s.tenants = []Tenant{
		{"t_qm", "启明证券"},
		{"t_jb", "江北城商行"},
		{"t_rh", "瑞和人寿"},
	}
	s.boxes = []*Box{
		{ID: "SH-01", TenantID: "t_qm", Site: "上海张江机房", GPU: "NVIDIA L20", GPUs: 2, VRAM: "48G×2", Mode: ModeExclusive, PrivateModel: strp("qwen3-8b · 私有客服模型")},
		{ID: "SH-02", TenantID: "t_qm", Site: "上海张江机房", GPU: "NVIDIA L20", GPUs: 2, VRAM: "48G×2", Mode: ModeSharedServing, PoolModel: strp("qwen3-32b")},
		{ID: "SZ-01", TenantID: "t_qm", Site: "深圳福田机房", GPU: "昇腾 910B", GPUs: 1, VRAM: "64G", Mode: ModeSharedStandby},
		{ID: "NJ-01", TenantID: "t_jb", Site: "南京江北机房", GPU: "NVIDIA L20", GPUs: 2, VRAM: "48G×2", Mode: ModeSharedServing, PoolModel: strp("glm-4.5-air")},
		{ID: "NJ-02", TenantID: "t_jb", Site: "南京江北机房", GPU: "昇腾 910B", GPUs: 1, VRAM: "64G", Mode: ModeExclusive},
		{ID: "BJ-01", TenantID: "t_rh", Site: "北京亦庄机房", GPU: "NVIDIA L20", GPUs: 2, VRAM: "48G×2", Mode: ModeExclusive, PrivateModel: strp("qwen3-14b · 私有精算模型")},
	}
	for _, b := range s.boxes {
		if b.PoolModel != nil {
			b.joined = now.Add(-time.Hour)
		}
	}
	// A short history, so the first paint has numbers in the ledger.
	for i := 8; i > 0; i-- {
		s.accrue(now.Add(-time.Duration(i) * 2 * time.Second))
	}
	s.addEvent(now.Add(-20*time.Second), "info", "平台已启动 · 接入盒子 6 台（启明证券 3 / 江北城商行 2 / 瑞和人寿 1）")
	s.addEvent(now.Add(-18*time.Second), "pool", "调度器已将 SH-02 纳入 Qwen3-32B 服务")
	s.addEvent(now.Add(-16*time.Second), "pool", "调度器已将 NJ-01 纳入 GLM-4.5-Air 服务")
	s.addEvent(now.Add(-10*time.Second), "tenant", "启明证券 开放共享：SZ-01 健康检查通过，等待调度")
}

// tenantNameOf fills the denormalized tenant name for a box.
func (s *Service) tenantNameOf(tid string) string {
	for _, t := range s.tenants {
		if t.ID == tid {
			return t.Name
		}
	}
	return tid
}

func (s *Service) box(id string) *Box {
	for _, b := range s.boxes {
		if b.ID == id {
			return b
		}
	}
	return nil
}

func (s *Service) addEvent(ts time.Time, level, text string) {
	s.events = append(s.events, &EventRow{ID: s.nextID, TS: float64(ts.UnixNano()) / 1e9, Level: level, Text: text})
	s.nextID++
}

// accrue is one metering tick: every serving box earns card-hours for its
// tenant and produces requests billed to the consumer (or a direct customer).
func (s *Service) accrue(ts time.Time) {
	tsec := float64(ts.UnixNano()) / 1e9
	consumers := make([]string, 0, len(s.tenants))
	for _, t := range s.tenants {
		consumers = append(consumers, t.ID)
	}
	for _, b := range s.boxes {
		if b.Mode != ModeSharedServing {
			continue
		}
		qty := CreditCHPerTick
		amount := round4(qty * CardHourCNY)
		s.ledger = append(s.ledger, &LedgerRow{ID: s.nextID, TS: tsec, TenantID: b.TenantID, TenantName: s.tenantNameOf(b.TenantID), BoxID: strp(b.ID),
			Kind: "credit", Qty: qty, Unit: "卡时", Amount: amount,
			Note: fmt.Sprintf("共享算力贡献 · %s 承载", deref(b.PoolModel))})
		s.nextID++
		b.TotalCardHours += qty
		model := deref(b.PoolModel)
		price := modelPrice(model)
		// One consumer's calls in a tick add up to one ledger line, so the
		// ledger shows real amounts instead of fractions of a cent.
		type bucket struct {
			tokens int
			amount float64
		}
		perConsumer := map[string]*bucket{}
		for i := 0; i < RequestsPerBox; i++ {
			tokens := MinTokensPerReq + s.rng.Intn(MaxTokensPerReq-MinTokensPerReq+1)
			amt := round6(float64(tokens) / 1e6 * price)
			consumer := "direct"
			if s.rng.Float64() < 0.55 {
				consumer = consumers[s.rng.Intn(len(consumers))]
			}
			cname := "服务商直客"
			if consumer != "direct" {
				cname = s.tenantNameOf(consumer)
			}
			s.reqs = append(s.reqs, &RequestRow{ID: s.nextID, TS: tsec, Model: model, ModelLabel: modelLabel(model), BoxID: b.ID,
				Tokens: tokens, Consumer: consumer, ConsumerName: cname, Amount: amt, LatencyMS: 180 + s.rng.Intn(720)})
			s.nextID++
			b.TodayTokens += int64(tokens)
			if consumer != "direct" {
				agg := perConsumer[consumer]
				if agg == nil {
					agg = &bucket{}
					perConsumer[consumer] = agg
				}
				agg.tokens += tokens
				agg.amount += amt
			}
		}
		order := make([]string, 0, len(perConsumer))
		for c := range perConsumer {
			order = append(order, c)
		}
		sort.Strings(order)
		for _, c := range order {
			agg := perConsumer[c]
			s.ledger = append(s.ledger, &LedgerRow{ID: s.nextID, TS: tsec, TenantID: c, TenantName: s.tenantNameOf(c), Kind: "consume",
				Qty: float64(agg.tokens), Unit: "tokens", Amount: -round4(agg.amount),
				Note: fmt.Sprintf("推理调用 · %s · %d tokens", modelLabel(model), agg.tokens)})
			s.nextID++
		}
	}
}

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func round4(v float64) float64 { return float64(int64(v*10000+0.5)) / 10000 }
func round6(v float64) float64 { return float64(int64(v*1000000+0.5)) / 1000000 }

// Tick advances the demo by one beat: recall drains complete, serving boxes
// meter a tick, standby boxes are picked up by the scheduler.
func (s *Service) Tick(now time.Time) []EventRow {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.now = now
	s.tick++
	fresh := []EventRow{}
	if s.autoFlow {
		for _, b := range s.boxes {
			if b.Mode == ModeDraining && !b.drainUntil.IsZero() && !now.Before(b.drainUntil) {
				other := "备用节点"
				for _, o := range s.boxes {
					if o.ID != b.ID && o.Mode == ModeSharedServing {
						other = o.ID
						break
					}
				}
				b.Mode = ModeExclusive
				b.PoolModel = nil
				b.drainUntil = time.Time{}
				text := fmt.Sprintf("%s 召回完成：%d 个在途任务已迁移至 %s，盒子交还 %s", b.ID, 1+s.rng.Intn(3), other, s.tenantNameOf(b.TenantID))
				s.addEvent(now, "recall", text)
				fresh = append(fresh, EventRow{TS: float64(now.UnixNano()) / 1e9, Level: "recall", Text: text})
			}
		}
		s.accrue(now)
		for _, b := range s.boxes {
			if b.Mode != ModeSharedStandby {
				continue
			}
			covered := map[string]bool{}
			for _, o := range s.boxes {
				if o.Mode == ModeSharedServing && o.PoolModel != nil {
					covered[*o.PoolModel] = true
				}
			}
			pick := poolModels[0].key
			for _, m := range poolModels {
				if !covered[m.key] {
					pick = m.key
					break
				}
			}
			b.Mode = ModeSharedServing
			b.PoolModel = strp(pick)
			b.joined = now
			text := fmt.Sprintf("调度器将 %s 纳入 %s 服务", b.ID, modelLabel(pick))
			s.addEvent(now, "pool", text)
			fresh = append(fresh, EventRow{TS: float64(now.UnixNano()) / 1e9, Level: "pool", Text: text})
		}
	}
	return fresh
}

// guard checks the box exists and belongs to tenant.
func (s *Service) guard(id, tenant string) (*Box, error) {
	b := s.box(id)
	if b == nil {
		return nil, ErrNotFound
	}
	if tenant == "" || b.TenantID != tenant {
		return nil, ErrForbidden
	}
	return b, nil
}

// Share opens an exclusive box to the shared pool: the tenant's manual
// switch (there is no automatic idle-share path).
func (s *Service) Share(id, tenant string, now time.Time) (Transition, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := s.guard(id, tenant)
	if err != nil {
		return Transition{}, err
	}
	if b.Mode != ModeExclusive {
		return Transition{}, fmt.Errorf("%w: 只有「独占」状态的盒子可以开放共享", ErrConflict)
	}
	steps := []Step{
		{"健康检查", fmt.Sprintf("加速器 %s · 驱动与网络正常", b.GPU)},
		{"清理本地环境", "无私有模型在运行，环境干净"},
		{"运行时基线校验", "agent 运行时与推理基线符合"},
		{"加入共享算力池", "已提交，等待调度器分配模型"},
	}
	if b.PrivateModel != nil {
		steps[1] = Step{"清理本地环境", fmt.Sprintf("已停止并清理「%s」的显存与临时权重", *b.PrivateModel)}
	}
	b.Mode = ModeSharedStandby
	b.PrivateModel = nil
	b.PoolModel = nil
	b.joined = now
	tname := s.tenantNameOf(b.TenantID)
	s.addEvent(now, "tenant", fmt.Sprintf("%s 开放共享：%s 通过校验，加入算力池待命", tname, b.ID))
	return Transition{OK: true, Steps: steps}, nil
}

// Recall takes a shared box back for its tenant. A standby box leaves the
// pool at once; a serving box stops taking new work and drains until the
// grace period ends.
func (s *Service) Recall(id, tenant string, now time.Time) (Transition, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := s.guard(id, tenant)
	if err != nil {
		return Transition{}, err
	}
	tname := s.tenantNameOf(b.TenantID)
	switch b.Mode {
	case ModeExclusive:
		return Transition{}, fmt.Errorf("%w: 盒子当前已是独占状态", ErrConflict)
	case ModeDraining:
		return Transition{OK: true, Steps: []Step{{"已在排空中", "等待在途任务排空"}}}, nil
	case ModeSharedStandby:
		b.Mode = ModeExclusive
		b.PoolModel = nil
		b.drainUntil = time.Time{}
		s.addEvent(now, "recall", fmt.Sprintf("%s 召回：%s 未承载任务，立即退出共享池", tname, b.ID))
		return Transition{OK: true, Steps: []Step{
			{"停止接收池内任务", "待命状态，无在途任务"},
			{"退出共享池", "池容量已释放"},
			{"交还租户", "现在可以部署本地私有模型"},
		}}, nil
	default: // shared_serving
		b.Mode = ModeDraining
		b.drainUntil = now.Add(time.Duration(DrainSeconds * float64(time.Second)))
		s.addEvent(now, "recall", fmt.Sprintf("%s 发起召回：%s 停止接新请求，进入排空（宽限 %d 秒 · 演示压缩）", tname, b.ID, int(DrainSeconds)))
		return Transition{OK: true, Steps: []Step{
			{"停止接收新请求", "网关已把新流量切到其他盒子"},
			{"排空在途请求", fmt.Sprintf("宽限 %d 秒（演示压缩，正式默认 5 分钟）", int(DrainSeconds))},
			{"任务迁移", "未完成请求自动重调度到池内其他节点"},
		}}, nil
	}
}

// FinalizeDrain ends the drain wait at once (the console's "complete now").
func (s *Service) FinalizeDrain(id, tenant string, now time.Time) error {
	s.mu.Lock()
	b, err := s.guard(id, tenant)
	if err != nil {
		s.mu.Unlock()
		return err
	}
	if b.Mode != ModeDraining {
		s.mu.Unlock()
		return fmt.Errorf("%w: 盒子不在排空状态", ErrConflict)
	}
	b.drainUntil = now.Add(-time.Second)
	s.mu.Unlock()
	s.Tick(now)
	return nil
}

// DeployPrivate puts a tenant's own model on an exclusive box.
func (s *Service) DeployPrivate(id, tenant, model string, now time.Time) (Transition, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := s.guard(id, tenant)
	if err != nil {
		return Transition{}, err
	}
	if b.Mode != ModeExclusive {
		return Transition{}, fmt.Errorf("%w: 共享中的盒子不能部署私有模型，请先召回", ErrConflict)
	}
	if model == "" {
		model = "qwen3-8b · 私有客服模型"
	}
	b.PrivateModel = strp(model)
	s.addEvent(now, "tenant", fmt.Sprintf("%s 在独占盒子 %s 部署本地私有模型「%s」（数据不出盒）", s.tenantNameOf(b.TenantID), b.ID, model))
	return Transition{OK: true, Steps: []Step{
		{"拉取私有模型", "来自租户自己的模型仓库"},
		{"本机加载", fmt.Sprintf("%s × %d · 仅本地显存", b.GPU, b.GPUs)},
		{"就绪", "数据不出盒，服务商不可见"},
	}}, nil
}

// InjectRequests puts an extra batch of inference requests through the
// serving boxes (the console's demo button).
func (s *Service) InjectRequests(n int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	var serving []*Box
	for _, b := range s.boxes {
		if b.Mode == ModeSharedServing && b.PoolModel != nil {
			serving = append(serving, b)
		}
	}
	if len(serving) == 0 {
		return fmt.Errorf("%w: 池内暂时没有承载中的盒子", ErrConflict)
	}
	if n <= 0 {
		n = 20
	}
	now := s.now
	tsec := float64(now.UnixNano()) / 1e9
	for i := 0; i < n; i++ {
		b := serving[s.rng.Intn(len(serving))]
		model := deref(b.PoolModel)
		tokens := MinTokensPerReq + s.rng.Intn(MaxTokensPerReq-MinTokensPerReq+1)
		amt := round6(float64(tokens) / 1e6 * modelPrice(model))
		consumer := "direct"
		if s.rng.Float64() < 0.55 {
			consumer = s.tenants[s.rng.Intn(len(s.tenants))].ID
		}
		cname := "服务商直客"
		if consumer != "direct" {
			cname = s.tenantNameOf(consumer)
		}
		s.reqs = append(s.reqs, &RequestRow{ID: s.nextID, TS: tsec, Model: model, ModelLabel: modelLabel(model), BoxID: b.ID,
			Tokens: tokens, Consumer: consumer, ConsumerName: cname, Amount: amt, LatencyMS: 180 + s.rng.Intn(720)})
		s.nextID++
		b.TodayTokens += int64(tokens)
		if consumer != "direct" {
			s.ledger = append(s.ledger, &LedgerRow{ID: s.nextID, TS: tsec, TenantID: consumer, TenantName: cname, Kind: "consume",
				Qty: float64(tokens), Unit: "tokens", Amount: -amt,
				Note: fmt.Sprintf("推理调用 · %s", modelLabel(model))})
			s.nextID++
		}
	}
	return nil
}

// Reset reseeds the fleet.
func (s *Service) Reset(now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reset(now)
}

// SetAutoFlow turns metering/scheduling ticks on or off.
func (s *Service) SetAutoFlow(on bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.autoFlow = on
}

// State builds the console snapshot.
func (s *Service) State() State {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now
	out := State{Now: float64(now.UnixNano()) / 1e9, Tick: s.tick}
	out.Tenants = append([]Tenant(nil), s.tenants...)

	for _, b := range s.boxes {
		c := *b
		c.TenantName = s.tenantNameOf(b.TenantID)
		c.DrainLeft = 0
		if b.Mode == ModeDraining && !b.drainUntil.IsZero() {
			if left := b.drainUntil.Sub(now).Seconds(); left > 0 {
				c.DrainLeft = float64(int(left*10+0.5)) / 10
			}
		}
		out.Boxes = append(out.Boxes, c)
		switch b.Mode {
		case ModeSharedServing:
			out.Cap.Serving++
		case ModeSharedStandby:
			out.Cap.Standby++
		case ModeDraining:
			out.Cap.Draining++
		default:
			out.Cap.Exclusive++
		}
	}
	sort.Slice(out.Boxes, func(i, j int) bool { return out.Boxes[i].ID < out.Boxes[j].ID })

	// Per-tenant metering.
	credit := map[string]float64{}
	consume := map[string]float64{}
	tokensBy := map[string]int64{}
	chBy := map[string]float64{}
	for _, l := range s.ledger {
		if l.Kind == "credit" {
			credit[l.TenantID] += l.Amount
			chBy[l.TenantID] += l.Qty
		} else {
			consume[l.TenantID] += -l.Amount
			tokensBy[l.TenantID] += int64(l.Qty)
		}
	}
	for _, t := range s.tenants {
		out.Summary = append(out.Summary, Summary{TenantID: t.ID, TenantName: t.Name,
			CardHours: round2(chBy[t.ID]), Credit: round2(credit[t.ID]), ConsumeTokens: tokensBy[t.ID],
			Consume: round2(consume[t.ID]), Net: round2(credit[t.ID] - consume[t.ID])})
	}

	// Pool models.
	for _, m := range poolModels {
		row := ModelRow{Key: m.key, Label: m.label, Price: m.price, Boxes: []string{}}
		for _, b := range out.Boxes {
			if b.Mode == ModeSharedServing && b.PoolModel != nil && *b.PoolModel == m.key {
				row.Boxes = append(row.Boxes, b.ID)
			}
		}
		for _, r := range s.reqs {
			if r.Model == m.key {
				row.Tokens += int64(r.Tokens)
				row.Revenue += r.Amount
			}
		}
		row.Revenue = round2(row.Revenue)
		out.Models = append(out.Models, row)
	}

	// Pool totals.
	for _, r := range s.reqs {
		out.Pool.Revenue += r.Amount
		out.Pool.Tokens += int64(r.Tokens)
	}
	out.Pool.RequestsTotal = int64(len(s.reqs))
	out.Pool.Revenue = round2(out.Pool.Revenue)

	// Latest rows, newest first.
	for i := len(s.ledger) - 1; i >= 0 && len(out.Ledger) < 60; i-- {
		l := *s.ledger[i]
		l.Amount = round4(l.Amount)
		out.Ledger = append(out.Ledger, l)
	}
	for i := len(s.reqs) - 1; i >= 0 && len(out.Requests) < 14; i-- {
		out.Requests = append(out.Requests, *s.reqs[i])
	}
	for i := len(s.events) - 1; i >= 0 && len(out.Events) < 26; i-- {
		out.Events = append(out.Events, *s.events[i])
	}
	out.Config = Config{CardHourCNY: CardHourCNY, DrainSeconds: DrainSeconds, AutoFlow: s.autoFlow, CreditPerTick: CreditCHPerTick}
	return out
}

func round2(v float64) float64 { return float64(int64(v*100+0.5)) / 100 }
