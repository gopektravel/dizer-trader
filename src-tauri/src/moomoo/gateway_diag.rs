//! D19 — OpenD gateway provenance and failure-correlation instrumentation.
//!
//! # WHY THIS EXISTS
//!
//! OpenD rotates the upstream **quote gateway** it talks to. Live sessions have been observed
//! reaching at least `49.51.78.184`, `43.153.233.241` and `49.51.78.96`, and in one session a
//! single endpoint produced `Network interruption.` across snapshot, history *and* every
//! subscription while other endpoints worked fine.
//!
//! Until now that distinction was unrecoverable. `GetGlobalState` carries the authoritative
//! upstream identity as `qot_svr_ip_addr` (`protocol.rs`), but the live application read only
//! `qot_logined`/`market_us` from it and threw the endpoint away. So when a session died there
//! was no way to tell these four apart:
//!
//! * `LOCAL_OPEND_UNAVAILABLE`      — OpenD.exe is gone / never started.
//! * `UPSTREAM_GATEWAY_FAILURE`     — one rotating quote endpoint is unhealthy.
//! * `RATE_LIMIT_OR_REQUEST_OVERLOAD` — we exceeded OpenD's historical request constraints.
//! * `QUOTE_LOGIN_FAILURE`          — OpenD is up but its quote session is unauthenticated.
//!
//! # WHAT THIS MODULE DOES — AND DELIBERATELY DOES NOT DO
//!
//! It **observes and records**. It never changes routing, never retries, never restarts OpenD,
//! never manipulates which upstream endpoint OpenD picks, and never blacklists an endpoint. The
//! brief for D19 is instrumentation-first, and the honest state of the evidence is not yet strong
//! enough to justify automatic failover. Building failover now would be guessing.
//!
//! # A CAUSALITY RULE ENFORCED IN THE TYPES
//!
//! `classify_failure` returns a [`Basis`] alongside every [`FailureClass`]. `UPSTREAM_GATEWAY_FAILURE`
//! is **structurally** only ever `EvidenceOnly`: a client can observe that many channels failed
//! against one stable endpoint, but it can never observe the upstream server's internal health.
//! Conflating the two is how a correlation becomes a fabricated root cause, so the type system
//! makes the honest answer the only one available.
//!
//! This module is deliberately free of Tauri/Tokio dependencies so its checks can be executed for
//! real by a standalone conformance binary (see `src/bin/gateway_diag_conformance.rs`) — this
//! machine cannot launch `cargo test --lib` (`STATUS_ENTRYPOINT_NOT_FOUND`).

use std::collections::VecDeque;

/// Rolling window used for every request-rate correlation. The brief asks for "the previous 30s",
/// and the T±30s failure timeline uses the same width so one number describes both.
pub const REQUEST_WINDOW_MS: i64 = 30_000;

/// Hard ceiling on retained request timestamps.
///
/// The window is time-bounded, but a pathological burst inside 30s could still grow the deque
/// without limit. This cap makes growth unconditionally bounded, which is what "cannot grow
/// indefinitely" actually requires — a time window alone does not guarantee it.
pub const REQUEST_EVENT_CAP: usize = 4_096;

/// Default capacity of the failure timeline ring buffer (T−30s … T+30s reconstruction).
pub const TIMELINE_CAPACITY: usize = 256;

/// Monotonic identifier for one MTAP session.
///
/// Incremented every time a new socket + `INIT_CONNECT` is established. Its purpose is
/// **staleness**: a failure recorded against generation *N* must never be allowed to contaminate
/// the health of generation *N+1*, or a dead endpoint keeps poisoning a healthy new session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default)]
pub struct SessionGeneration(pub u64);

impl std::fmt::Display for SessionGeneration {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl SessionGeneration {
    pub fn next(self) -> Self {
        SessionGeneration(self.0 + 1)
    }
}

/// The provider's own quote-login flag (`GetGlobalState.qot_logined`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuoteLogin {
    /// Never handshaken, or the handshake itself failed.
    Unknown,
    LoggedIn,
    LoggedOut,
}

impl QuoteLogin {
    pub fn as_str(self) -> &'static str {
        match self {
            QuoteLogin::Unknown => "UNKNOWN",
            QuoteLogin::LoggedIn => "LOGGED_IN",
            QuoteLogin::LoggedOut => "LOGGED_OUT",
        }
    }

    pub fn from_flag(flag: Option<bool>) -> Self {
        match flag {
            Some(true) => QuoteLogin::LoggedIn,
            Some(false) => QuoteLogin::LoggedOut,
            None => QuoteLogin::Unknown,
        }
    }
}

/// The operation class of an outbound request.
///
/// Classifying from the **protocol id** rather than from the call site matters: `rpc()` is the one
/// funnel every outbound frame passes through, so tagging there is complete by construction and
/// cannot silently miss a new request type added later.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestKind {
    Handshake,
    Snapshot,
    HistoricalBars,
    Subscription,
    KeepAlive,
    /// An unsolicited provider push (L1 / L2 / Ticker / KL) or a decode failure on one.
    ///
    /// Kept distinct because a discarded push is ambiguous evidence: it can mean the upstream sent
    /// corrupt data, or that our own parser has a bug. Neither is established, so `Push` is
    /// deliberately EXCLUDED from the multi-channel test that can produce an upstream verdict —
    /// it may appear in a failure record, but it never helps accuse the gateway. Under-claiming
    /// costs a diagnostic; over-claiming manufactures a root cause.
    Push,
    Other,
}

impl RequestKind {
    pub fn as_str(self) -> &'static str {
        match self {
            RequestKind::Handshake => "HANDSHAKE",
            RequestKind::Snapshot => "SNAPSHOT",
            RequestKind::HistoricalBars => "HISTORY",
            RequestKind::Subscription => "SUBSCRIPTION",
            RequestKind::KeepAlive => "KEEPALIVE",
            RequestKind::Push => "PUSH",
            RequestKind::Other => "OTHER",
        }
    }

    /// Whether this request consumes OpenD's **historical** request quota, the constraint the
    /// brief explicitly wants correlated against future disconnects.
    ///
    /// Keepalives are excluded on purpose: they are periodic transport maintenance, not user
    /// demand, and counting them would drown the signal the audit is looking for.
    pub fn consumes_historical_quota(self) -> bool {
        matches!(self, RequestKind::HistoricalBars | RequestKind::Snapshot)
    }

    /// Whether a failure of this class may contribute to an upstream-gateway verdict.
    /// See the `Push` variant for why pushes do not.
    pub fn counts_toward_upstream_attribution(self) -> bool {
        !matches!(self, RequestKind::Push | RequestKind::KeepAlive | RequestKind::Handshake)
    }
}

/// Maps a Moomoo protocol id to its operation class.
pub fn request_kind_for_proto(proto: u32) -> RequestKind {
    match proto {
        1001 | 1002 | 3003 => RequestKind::Handshake, // INIT_CONNECT, GET_GLOBAL_STATE, GET_SUB_INFO
        3001 => RequestKind::Subscription,             // QOT_SUB
        3006 | 3103 => RequestKind::HistoricalBars,    // QOT_GET_KL, QOT_REQUEST_HISTORY_KL
        3203 => RequestKind::Snapshot,                 // QOT_GET_SECURITY_SNAPSHOT
        1004 => RequestKind::KeepAlive,                 // KEEP_ALIVE
        _ => RequestKind::Other,
    }
}

/// Request counts over the trailing [`REQUEST_WINDOW_MS`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct RequestRateCounts {
    pub total: u32,
    pub snapshot: u32,
    pub history: u32,
    pub subscription: u32,
    /// Requests that count against the historical quota (`history` + `snapshot`).
    pub quota_relevant: u32,
    pub window_ms: i64,
}

impl RequestRateCounts {
    pub fn render(self) -> String {
        format!(
            "total={} history={} snapshot={} subscription={} quotaRelevant={} windowMs={}",
            self.total, self.history, self.snapshot, self.subscription, self.quota_relevant, self.window_ms
        )
    }
}

/// Bounded rolling window of request events.
#[derive(Debug, Clone)]
pub struct RequestRateWindow {
    events: VecDeque<(i64, RequestKind)>,
    cap: usize,
}

impl Default for RequestRateWindow {
    fn default() -> Self {
        Self::new(REQUEST_EVENT_CAP)
    }
}

impl RequestRateWindow {
    pub fn new(cap: usize) -> Self {
        RequestRateWindow { events: VecDeque::new(), cap }
    }

    /// Records one outbound request. Out-of-order timestamps are tolerated (clock adjustments can
    /// move `now_ms()` backwards) rather than panicking or corrupting the window.
    pub fn note(&mut self, at_ms: i64, kind: RequestKind) {
        if self.events.len() >= self.cap {
            self.events.pop_front();
        }
        self.events.push_back((at_ms, kind));
    }

    /// Drops everything older than the window ending at `at_ms`, then reports the counts.
    pub fn counts_at(&mut self, at_ms: i64) -> RequestRateCounts {
        let cutoff = at_ms - REQUEST_WINDOW_MS;
        while let Some(&(ts, _)) = self.events.front() {
            if ts < cutoff {
                self.events.pop_front();
            } else {
                break;
            }
        }
        let mut counts = RequestRateCounts { window_ms: REQUEST_WINDOW_MS, ..Default::default() };
        for &(_, kind) in self.events.iter() {
            counts.total += 1;
            match kind {
                RequestKind::Snapshot => counts.snapshot += 1,
                RequestKind::HistoricalBars => counts.history += 1,
                RequestKind::Subscription => counts.subscription += 1,
                _ => {}
            }
            if kind.consumes_historical_quota() {
                counts.quota_relevant += 1;
            }
        }
        counts
    }

    pub fn retained(&self) -> usize {
        self.events.len()
    }
}

/// The authoritative identity of the upstream quote gateway, as reported by OpenD itself.
///
/// `gateway_ip` comes from `GetGlobalState.qot_svr_ip_addr` — the provider's own report, NOT an
/// inference from unrelated sockets, which the brief explicitly forbids.
///
/// `gateway_port` is `None` by design: OpenD does not report the upstream port in the global
/// state. It is left honestly absent rather than back-filled from the local endpoint or a guessed
/// default, because a wrong port in provenance is worse than an absent one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayIdentity {
    pub gateway_ip: Option<String>,
    pub gateway_port: Option<u16>,
    pub local_host: String,
    pub local_port: u16,
    pub quote_login: QuoteLogin,
    pub server_ver: Option<i64>,
    pub market_session: Option<String>,
    pub session_generation: SessionGeneration,
    pub observed_at_ms: i64,
}

impl GatewayIdentity {
    /// Canonical single-token rendering used in every provenance line.
    ///
    /// An unknown endpoint renders as `unknown` rather than being omitted, so a provenance record
    /// can never be misread as "endpoint confirmed identical to the previous one".
    pub fn render(&self) -> String {
        match (&self.gateway_ip, self.gateway_port) {
            (Some(ip), Some(port)) => format!("{ip}:{port}"),
            (Some(ip), None) => format!("{ip}"),
            (None, _) => "unknown".to_string(),
        }
    }
}

/// One bounded structured event emitted when the upstream quote gateway rotates.
///
/// Exactly one event per *actual* change. Repeated observations of the same endpoint produce
/// nothing, so a long-lived session on a stable gateway is silent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayChange {
    pub event: &'static str,
    pub old_gateway: String,
    pub new_gateway: String,
    pub session_generation: SessionGeneration,
    pub quote_login: QuoteLogin,
    pub at_ms: i64,
}

impl GatewayChange {
    pub fn render(&self) -> String {
        format!(
            "[d19] event={} oldGateway={} newGateway={} timestamp={} sessionGeneration={} quoteLoginState={}",
            self.event, self.old_gateway, self.new_gateway, self.at_ms, self.session_generation.0, self.quote_login.as_str()
        )
    }
}

/// Tracks the current gateway identity and emits at most one change event per real rotation.
#[derive(Debug, Clone, Default)]
pub struct GatewayTracker {
    current: Option<GatewayIdentity>,
    observed: u64,
    changes: u64,
}

impl GatewayTracker {
    pub fn current(&self) -> Option<&GatewayIdentity> {
        self.current.as_ref()
    }

    pub fn observations(&self) -> u64 {
        self.observed
    }

    pub fn changes(&self) -> u64 {
        self.changes
    }

    /// Records an observation and returns a change event **only** when the upstream endpoint
    /// actually differs from the last one seen.
    ///
    /// Two deliberate non-events:
    /// * the **first** observation only establishes identity — there is nothing to have changed
    ///   *from*, and emitting would be noise;
    /// * a **session generation bump on the same endpoint** is not a gateway change. Conflating
    ///   "OpenD reconnected" with "the gateway rotated" is precisely the confusion this task
    ///   exists to remove, so the generation is carried *in* the event without triggering it.
    pub fn observe(&mut self, next: GatewayIdentity) -> Option<GatewayChange> {
        self.observed += 1;
        let previous = self.current.replace(next.clone());
        let previous = match previous {
            Some(p) => p,
            None => return None,
        };
        if previous.gateway_ip == next.gateway_ip && previous.gateway_port == next.gateway_port {
            return None;
        }
        self.changes += 1;
        Some(GatewayChange {
            event: "OPEND_GATEWAY_CHANGED",
            old_gateway: previous.render(),
            new_gateway: next.render(),
            session_generation: next.session_generation,
            quote_login: next.quote_login,
            at_ms: next.observed_at_ms,
        })
    }
}

/// How a classification was arrived at.
///
/// This is the honesty boundary of the whole module. `Observed` means the provider or the local
/// socket state stated it directly. `EvidenceOnly` means we inferred a strong pattern that is
/// consistent with the class but does not establish it. `Insufficient` means the evidence did not
/// support any specific class.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Basis {
    Observed,
    EvidenceOnly,
    Insufficient,
}

impl Basis {
    pub fn as_str(self) -> &'static str {
        match self {
            Basis::Observed => "OBSERVED",
            Basis::EvidenceOnly => "EVIDENCE_ONLY",
            Basis::Insufficient => "INSUFFICIENT",
        }
    }
}

/// Why a failure happened — as far as the evidence honestly supports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureClass {
    LocalOpenDUnavailable,
    QuoteLoginFailure,
    UpstreamGatewayFailure,
    RateLimitOrRequestOverload,
    SubscriptionRejection,
    NetworkTransportFailure,
    Unknown,
}

impl FailureClass {
    pub fn as_str(self) -> &'static str {
        match self {
            FailureClass::LocalOpenDUnavailable => "LOCAL_OPEND_UNAVAILABLE",
            FailureClass::QuoteLoginFailure => "QUOTE_LOGIN_FAILURE",
            FailureClass::UpstreamGatewayFailure => "UPSTREAM_GATEWAY_FAILURE",
            FailureClass::RateLimitOrRequestOverload => "RATE_LIMIT_OR_REQUEST_OVERLOAD",
            FailureClass::SubscriptionRejection => "SUBSCRIPTION_REJECTION",
            FailureClass::NetworkTransportFailure => "NETWORK_TRANSPORT_FAILURE",
            FailureClass::Unknown => "UNKNOWN",
        }
    }
}

/// Locally-configured request-rate threshold for raising a *rate* hypothesis.
///
/// Deliberately a **hypothesis generator**, never an enforcement mechanism: exceeding it means
/// "worth correlating", not "we caused this". It is configurable because the real OpenD quota is
/// account/feed dependent and this build must not pretend to know it. Nothing in this codebase
/// ever deliberately exceeds a provider limit to test the hypothesis — that would be an
/// availability experiment run against a third party.
pub const DEFAULT_QUOTA_HYPOTHESIS_THRESHOLD: u32 = 60;

/// Everything known about one failure, gathered at the point it is observed.
#[derive(Debug, Clone)]
pub struct FailureEvidence {
    pub at_ms: i64,
    pub session_generation: SessionGeneration,
    /// Authoritative upstream endpoint, when OpenD reported one.
    pub gateway_ip: Option<String>,
    /// Whether a gateway rotation was observed inside the current session. A rotation in progress
    /// is a different situation from a stable endpoint failing, and must not be read as upstream
    /// degradation of any single endpoint.
    pub gateway_changed_recently: bool,
    pub quote_login: QuoteLogin,
    /// Whether OpenD's **local** port was accepting connections when the failure was seen.
    pub local_gateway_reachable: bool,
    pub request_kind: RequestKind,
    pub symbol: Option<String>,
    pub capability: Option<String>,
    pub market_session: Option<String>,
    pub entitlement: Option<String>,
    pub error_code: Option<i64>,
    pub error_message: Option<String>,
    pub rates: RequestRateCounts,
    /// Distinct operation classes observed failing inside the window.
    pub failing_channels: Vec<RequestKind>,
    /// Whether the provider itself rejected a subscription (a non-zero `ret_type` on `QOT_SUB`).
    pub subscription_rejected: bool,
    pub quota_hypothesis_threshold: u32,
}

impl FailureEvidence {
    /// Distinct failing channels. Duplicates collapse, because "three history requests failed"
    /// is one failing channel, not three, and counting them would fake multi-channel evidence.
    ///
    /// `Push` entries are dropped entirely: a discarded push proves something about our parser or
    /// about corrupt upstream data, never about upstream *health*, so it must not manufacture the
    /// multi-channel pattern that accuses a gateway.
    pub fn distinct_failing_channels(&self) -> Vec<RequestKind> {
        let mut seen: Vec<RequestKind> = Vec::new();
        for kind in &self.failing_channels {
            if !kind.counts_toward_upstream_attribution() {
                continue;
            }
            if !seen.contains(kind) {
                seen.push(*kind);
            }
        }
        seen
    }

    fn message_is(&self, needles: &[&str]) -> bool {
        match &self.error_message {
            Some(m) => {
                let lower = m.to_ascii_lowercase();
                needles.iter().any(|n| lower.contains(n))
            }
            None => false,
        }
    }

    fn login_shaped(&self) -> bool {
        self.quote_login == QuoteLogin::LoggedOut
            || self.message_is(&["login", "log in", "not logged", "auth", "unauthor", "verify"])
    }

    fn rate_shaped(&self) -> bool {
        self.message_is(&[
            "quota", "rate limit", "too many", "too frequent", "frequency", "exceed", "limit",
        ])
    }

    fn transport_shaped(&self) -> bool {
        self.message_is(&[
            "network", "connection", "reset", "timed out", "timeout", "interruption", "closed",
            "broken pipe", "eof",
        ])
    }

    /// Whether a usable upstream endpoint identity was actually obtained.
    ///
    /// A missing value and a blank value are both "unidentified". Treating `Some("")` as an
    /// identity would let a failure be attributed to an endpoint that has no name — the exact
    /// fabrication the causality rule exists to prevent.
    pub fn has_identified_gateway(&self) -> bool {
        self.gateway_ip.as_deref().map(|ip| !ip.trim().is_empty()).unwrap_or(false)
    }
}

/// A classification plus the evidence that produced it.
#[derive(Debug, Clone)]
pub struct FailureClassification {
    pub class: FailureClass,
    pub basis: Basis,
    pub evidence: Vec<String>,
}

impl FailureClassification {
    pub fn render(&self) -> String {
        format!(
            "class={} basis={} evidence=[{}]",
            self.class.as_str(),
            self.basis.as_str(),
            self.evidence.join("; ")
        )
    }
}

/// Classifies a failure from evidence alone.
///
/// # Precedence (documented because order decides real cases)
///
/// 1. **Local OpenD unavailable** — the local port was not accepting connections. Nothing about an
///    upstream endpoint can be concluded from a client that cannot reach OpenD at all.
/// 2. **Quote login failure** — OpenD is up but unauthenticated, or the error is auth-shaped.
/// 3. **Rate limit / request overload** — the provider said so explicitly, or the locally measured
///    rate crossed the configured hypothesis threshold (that branch is `EvidenceOnly`; only a
///    provider-stated quota is `Observed`).
/// 4. **Subscription rejection** — a subscription was explicitly rejected while nothing else failed.
/// 5. **Upstream gateway failure** — a *stable, known* endpoint with ≥2 distinct channels failing
///    while quote login was healthy. Always `EvidenceOnly`.
/// 6. **Network transport failure** — transport-shaped error without the above.
/// 7. **Unknown** — evidence did not support anything more specific.
///
/// Rule 5 is deliberately gated on a *known* endpoint: with an unknown gateway there is nothing to
/// attribute a failure to, and calling it upstream would be inventing an endpoint.
pub fn classify_failure(ev: &FailureEvidence) -> FailureClassification {
    let channels = ev.distinct_failing_channels();
    let mut evidence: Vec<String> = Vec::new();
    evidence.push(format!("localReachable={}", ev.local_gateway_reachable));
    evidence.push(format!("gateway={}", ev.gateway_ip.clone().unwrap_or_else(|| "unknown".into())));
    evidence.push(format!("quoteLogin={}", ev.quote_login.as_str()));
    evidence.push(format!("failingChannels={}", channels.len()));

    if !ev.local_gateway_reachable {
        evidence.push("OpenD local gateway port not accepting connections".to_string());
        return FailureClassification {
            class: FailureClass::LocalOpenDUnavailable,
            basis: Basis::Observed,
            evidence,
        };
    }

    if ev.login_shaped() {
        evidence.push("quote session unauthenticated or auth-shaped error".to_string());
        return FailureClassification {
            class: FailureClass::QuoteLoginFailure,
            basis: Basis::Observed,
            evidence,
        };
    }

    if ev.rate_shaped() {
        evidence.push("provider returned a quota/rate-limit shaped error".to_string());
        return FailureClassification {
            class: FailureClass::RateLimitOrRequestOverload,
            basis: Basis::Observed,
            evidence,
        };
    }
    if ev.rates.quota_relevant > ev.quota_hypothesis_threshold {
        evidence.push(format!(
            "quotaRelevant={} exceeds local hypothesis threshold={} (correlation only, not provider-confirmed)",
            ev.rates.quota_relevant, ev.quota_hypothesis_threshold
        ));
        return FailureClassification {
            class: FailureClass::RateLimitOrRequestOverload,
            basis: Basis::EvidenceOnly,
            evidence,
        };
    }

    if ev.subscription_rejected && channels.len() == 1 && channels[0] == RequestKind::Subscription {
        evidence.push("subscription explicitly rejected, no other channel failing".to_string());
        return FailureClassification {
            class: FailureClass::SubscriptionRejection,
            basis: Basis::Observed,
            evidence,
        };
    }

    let multi_channel = channels.len() >= 2;
    if multi_channel && ev.has_identified_gateway() && !ev.gateway_changed_recently && ev.quote_login == QuoteLogin::LoggedIn
    {
        let names: Vec<&str> = channels.iter().map(|c| c.as_str()).collect();
        evidence.push(format!(
            "stable known endpoint with {} distinct channels failing while quote login healthy: [{}]",
            channels.len(),
            names.join(",")
        ));
        evidence.push(
            "correlation only; upstream server internal state is not observable from this client"
                .to_string(),
        );
        // Always EvidenceOnly — see the module header.
        return FailureClassification {
            class: FailureClass::UpstreamGatewayFailure,
            basis: Basis::EvidenceOnly,
            evidence,
        };
    }

    if ev.transport_shaped() {
        evidence.push("transport-shaped error without gateway or rate evidence".to_string());
        return FailureClassification {
            class: FailureClass::NetworkTransportFailure,
            basis: Basis::Observed,
            evidence,
        };
    }

    evidence.push("no class matched the available evidence".to_string());
    FailureClassification { class: FailureClass::Unknown, basis: Basis::Insufficient, evidence }
}

/// Bounded record of which operation classes failed recently.
///
/// This is what distinguishes the observed D19 signature — snapshot **and** history **and** every
/// subscription failing at once — from a single isolated request failing. Without it every failure
/// looks like one channel, and the classifier could never legitimately reach an upstream verdict.
///
/// Bounded like every other buffer here: a failure storm must not turn the diagnostic into the
/// memory problem it is meant to help find.
#[derive(Debug, Clone)]
pub struct RecentFailures {
    events: VecDeque<(i64, RequestKind)>,
    cap: usize,
}

impl Default for RecentFailures {
    fn default() -> Self {
        Self::new(64)
    }
}

impl RecentFailures {
    pub fn new(cap: usize) -> Self {
        RecentFailures { events: VecDeque::new(), cap }
    }

    pub fn note(&mut self, at_ms: i64, kind: RequestKind) {
        if self.events.len() >= self.cap {
            self.events.pop_front();
        }
        self.events.push_back((at_ms, kind));
    }

    /// Distinct operation classes that failed within `at_ms - window_ms ..= at_ms`, oldest first.
    pub fn distinct_since(&self, at_ms: i64, window_ms: i64) -> Vec<RequestKind> {
        let cutoff = at_ms - window_ms;
        let mut seen: Vec<RequestKind> = Vec::new();
        for &(ts, kind) in self.events.iter() {
            if ts < cutoff {
                continue;
            }
            if !seen.contains(&kind) {
                seen.push(kind);
            }
        }
        seen
    }

    pub fn retained(&self) -> usize {
        self.events.len()
    }
}

/// One entry in the bounded failure timeline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TimelineEvent {
    pub at_ms: i64,
    /// Stable discriminator: `SESSION_START`, `SESSION_END`, `GATEWAY_CHANGED`, `RPC_SENT`,
    /// `RPC_FAILED`, `DECODE_FAILED`, `QUOTE_LOGIN`.
    pub kind: &'static str,
    pub detail: String,
    pub session_generation: SessionGeneration,
    pub gateway_ip: Option<String>,
}

impl TimelineEvent {
    pub fn render(&self) -> String {
        format!(
            "at={} kind={} sessionGeneration={} gateway={} detail={}",
            self.at_ms,
            self.kind,
            self.session_generation.0,
            self.gateway_ip.clone().unwrap_or_else(|| "unknown".into()),
            self.detail
        )
    }
}

/// Fixed-capacity ring buffer of diagnostic events.
///
/// Bounded by *construction*, not by pruning: the buffer can never hold more than `capacity`
/// entries, so memory is O(1) regardless of session length or error rate. Reconstructing
/// "what happened immediately before OpenD failed" is the goal; an unbounded log would trade the
/// very problem this task exists to fix (D1's log flood) for a new one.
#[derive(Debug, Clone)]
pub struct Timeline {
    entries: VecDeque<TimelineEvent>,
    capacity: usize,
    dropped: u64,
}

impl Default for Timeline {
    fn default() -> Self {
        Self::new(TIMELINE_CAPACITY)
    }
}

impl Timeline {
    pub fn new(capacity: usize) -> Self {
        Timeline { entries: VecDeque::with_capacity(capacity.min(1024)), capacity, dropped: 0 }
    }

    pub fn push(&mut self, event: TimelineEvent) {
        if self.capacity == 0 {
            self.dropped += 1;
            return;
        }
        while self.entries.len() >= self.capacity {
            self.entries.pop_front();
            self.dropped += 1;
        }
        self.entries.push_back(event);
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    /// Events inside `[at_ms - before_ms, at_ms + after_ms]`, oldest first.
    pub fn window(&self, at_ms: i64, before_ms: i64, after_ms: i64) -> Vec<&TimelineEvent> {
        let lo = at_ms - before_ms;
        let hi = at_ms + after_ms;
        self.entries.iter().filter(|e| e.at_ms >= lo && e.at_ms <= hi).collect()
    }

    /// Compact one-line rendering of a T±window slice, for attaching to a failure record.
    pub fn window_summary(&self, at_ms: i64, before_ms: i64, after_ms: i64) -> String {
        let entries = self.window(at_ms, before_ms, after_ms);
        let parts: Vec<String> = entries.iter().map(|e| e.render()).collect();
        format!("events={} [{}]", entries.len(), parts.join(" | "))
    }
}

/// Whether a failure recorded against `recorded` may still affect the health of `current`.
///
/// A failure from an older session generation is **stale by construction**: it describes a socket
/// that no longer exists. Letting it through would let one dead endpoint keep faulting a fresh,
/// healthy session — the contamination the brief calls out as test L.
pub fn affects_current_health(recorded: SessionGeneration, current: SessionGeneration) -> bool {
    recorded >= current
}

/// The complete provenance bundle attached to a relevant Moomoo/OpenD failure.
#[derive(Debug, Clone)]
pub struct FailureProvenance {
    pub event: &'static str,
    pub gateway: String,
    pub local_endpoint: String,
    pub session_generation: SessionGeneration,
    pub request_kind: &'static str,
    pub symbol: Option<String>,
    pub capability: Option<String>,
    pub market_session: Option<String>,
    pub entitlement: Option<String>,
    pub quote_login: QuoteLogin,
    pub rates_30s: RequestRateCounts,
    pub error_code: Option<i64>,
    pub error_message: Option<String>,
    pub transport_state: String,
    pub classification: FailureClassification,
    pub timeline_window: String,
    /// Whether this failure was recorded against a generation older than the live session.
    ///
    /// Such a record describes a socket that no longer exists. It is still logged — the evidence
    /// is worth keeping — but it is marked so it can never be read as a fault of the current
    /// session, which is the contamination test L guards against.
    pub stale_session: bool,
}

impl FailureProvenance {
    /// Renders exactly ONE structured line.
    ///
    /// One line per failure is a hard requirement: the point of this instrumentation is to make
    /// failures diagnosable, and a per-request flood would recreate D1 and bury the evidence.
    pub fn render(&self) -> String {
        let opt = |v: &Option<String>| v.clone().unwrap_or_else(|| "-".to_string());
        format!(
            "[d19] event={} gateway={} localEndpoint={} sessionGeneration={} staleSession={} requestType={} symbol={} capability={} marketSession={} entitlement={} quoteLoginState={} errorCode={} errorMessage={} transport={} {} {} timeline[{}]",
            self.event,
            self.gateway,
            self.local_endpoint,
            self.session_generation.0,
            self.stale_session,
            self.request_kind,
            opt(&self.symbol),
            opt(&self.capability),
            opt(&self.market_session),
            opt(&self.entitlement),
            self.quote_login.as_str(),
            self.error_code.map(|c| c.to_string()).unwrap_or_else(|| "-".into()),
            self.error_message.clone().unwrap_or_else(|| "-".into()),
            self.transport_state,
            self.rates_30s.render(),
            self.classification.render(),
            self.timeline_window
        )
    }
}

/// D19 conformance checks.
///
/// A normal (non-`#[cfg(test)]`) module for the same reason as the bars scheduler's: this machine
/// cannot launch `cargo test --lib` (`0xc0000139 STATUS_ENTRYPOINT_NOT_FOUND`), so instrumentation
/// nobody has ever executed is not verified. `src/bin/gateway_diag_conformance.rs` runs these for
/// real; the `#[cfg(test)]` wrappers call the SAME functions, so the two runners cannot drift.
pub mod conformance {
    use super::*;

    fn identity(ip: Option<&str>, gen: u64, login: QuoteLogin, at_ms: i64) -> GatewayIdentity {
        GatewayIdentity {
            gateway_ip: ip.map(|s| s.to_string()),
            gateway_port: None,
            local_host: "127.0.0.1".to_string(),
            local_port: 11111,
            quote_login: login,
            server_ver: Some(1_000_000),
            market_session: Some("RTH".to_string()),
            session_generation: SessionGeneration(gen),
            observed_at_ms: at_ms,
        }
    }

    fn evidence(kind: RequestKind, message: &str) -> FailureEvidence {
        FailureEvidence {
            at_ms: 1_700_000_000_000,
            session_generation: SessionGeneration(7),
            gateway_ip: Some("49.51.78.184".to_string()),
            gateway_changed_recently: false,
            quote_login: QuoteLogin::LoggedIn,
            local_gateway_reachable: true,
            request_kind: kind,
            symbol: Some("SPY".to_string()),
            capability: Some("historicalBars".to_string()),
            market_session: Some("RTH".to_string()),
            entitlement: Some("REALTIME".to_string()),
            error_code: None,
            error_message: Some(message.to_string()),
            rates: RequestRateCounts::default(),
            failing_channels: vec![kind],
            subscription_rejected: false,
            quota_hypothesis_threshold: DEFAULT_QUOTA_HYPOTHESIS_THRESHOLD,
        }
    }

    /// Builds a provenance bundle the way the live call site does, from a classification.
    fn provenance_for(ev: &FailureEvidence, evs: &Timeline) -> FailureProvenance {
        FailureProvenance {
            event: "MOOMOO_FAILURE",
            gateway: ev.gateway_ip.clone().unwrap_or_else(|| "unknown".to_string()),
            local_endpoint: "127.0.0.1:11111".to_string(),
            session_generation: ev.session_generation,
            request_kind: ev.request_kind.as_str(),
            symbol: ev.symbol.clone(),
            capability: ev.capability.clone(),
            market_session: ev.market_session.clone(),
            entitlement: ev.entitlement.clone(),
            quote_login: ev.quote_login,
            rates_30s: ev.rates,
            error_code: ev.error_code,
            error_message: ev.error_message.clone(),
            transport_state: "socket_open".to_string(),
            classification: classify_failure(ev),
            timeline_window: evs.window_summary(ev.at_ms, REQUEST_WINDOW_MS, REQUEST_WINDOW_MS),
            stale_session: false,
        }
    }

    pub fn checks() -> Vec<(&'static str, fn())> {
        vec![
            ("A_gateway_identity_is_captured", a_gateway_identity_is_captured),
            ("B_gateway_change_emits_exactly_one_event", b_gateway_change_emits_exactly_one_event),
            ("C_repeated_same_gateway_emits_nothing", c_repeated_same_gateway_emits_nothing),
            ("D_history_failure_carries_gateway_provenance", d_history_failure_carries_gateway_provenance),
            ("E_subscription_failure_carries_gateway_provenance", e_subscription_failure_carries_gateway_provenance),
            ("F_snapshot_failure_carries_gateway_provenance", f_snapshot_failure_carries_gateway_provenance),
            ("G_rolling_request_counts_are_correct", g_rolling_request_counts_are_correct),
            ("H_timeline_is_bounded", h_timeline_is_bounded),
            ("I_quote_login_failure_is_separate", i_quote_login_failure_is_separate),
            ("J_local_opend_unavailable_is_separate", j_local_opend_unavailable_is_separate),
            ("K_generic_interruption_is_not_called_upstream", k_generic_interruption_is_not_called_upstream),
            ("L_stale_generation_cannot_contaminate_health", l_stale_generation_cannot_contaminate_health),
            ("M_multi_channel_on_stable_gateway_is_upstream_evidence", m_multi_channel_on_stable_gateway_is_upstream_evidence),
            ("N_upstream_is_never_claimed_as_proven", n_upstream_is_never_claimed_as_proven),
            ("O_request_kind_maps_every_protocol_id", o_request_kind_maps_every_protocol_id),
            ("P_failure_channel_window_distinguishes_one_from_many", p_failure_channel_window_distinguishes_one_from_many),
            ("Q_upstream_endpoint_decodes_and_reaches_provenance", q_upstream_endpoint_decodes_and_reaches_provenance),
            ("R_push_failures_cannot_manufacture_upstream_verdict", r_push_failures_cannot_manufacture_upstream_verdict),
        ]
    }

    /// Minimal protobuf writer for a length-delimited field (wire type 2).
    fn put_bytes_field(out: &mut Vec<u8>, field: u32, value: &[u8]) {
        out.push((((field << 3) | 2) & 0x7f) as u8);
        if field >= 16 {
            out.push((((field << 3) | 2) >> 7) as u8);
        }
        out.push(value.len() as u8);
        out.extend_from_slice(value);
    }

    fn put_varint_field(out: &mut Vec<u8>, field: u32, value: u64) {
        out.push((((field << 3) | 0) & 0x7f) as u8);
        if field >= 16 {
            out.push((((field << 3) | 0) >> 7) as u8);
        }
        out.push(value as u8);
    }

    // --- Q: the authoritative field is DECODED and reaches provenance ----------------------
    pub fn q_upstream_endpoint_decodes_and_reaches_provenance() {
        // This is the check that would have caught D19 at the source.
        //
        // `qot_svr_ip_addr` is GLOBAL_STATE **field 13**. It was decoded correctly all along, but
        // the live app read only `qot_logined`/`market_us` and threw it away — and the existing
        // `global_state_parses` test never set field 13, so nothing noticed. This builds a real
        // GLOBAL_STATE payload carrying the endpoint and follows it all the way to the provenance
        // line, proving the field is decoded AND consumed.
        let mut s2c = Vec::new();
        put_varint_field(&mut s2c, 2, 8); // market_us
        put_varint_field(&mut s2c, 6, 1); // qot_logined
        put_bytes_field(&mut s2c, 13, b"49.51.78.184");

        let gs = crate::moomoo::protocol::parse_global_state_s2c(&s2c).expect("GLOBAL_STATE must decode");
        assert_eq!(
            gs.qot_svr_ip_addr.as_deref(),
            Some("49.51.78.184"),
            "field 13 is the authoritative upstream endpoint and must decode"
        );
        assert!(gs.qot_logined);

        // Now build the identity the way `open_connection` does, and follow it into provenance.
        let identity = GatewayIdentity {
            gateway_ip: gs.qot_svr_ip_addr.clone(),
            gateway_port: None,
            local_host: "127.0.0.1".to_string(),
            local_port: 11111,
            quote_login: QuoteLogin::from_flag(Some(gs.qot_logined)),
            server_ver: Some(gs.server_ver),
            market_session: Some("RTH".to_string()),
            session_generation: SessionGeneration(3),
            observed_at_ms: 1_000,
        };
        assert_eq!(identity.render(), "49.51.78.184", "endpoint reaches the identity");

        let mut ev = evidence(RequestKind::HistoricalBars, "Network interruption.");
        ev.gateway_ip = gs.qot_svr_ip_addr.clone();
        ev.quote_login = identity.quote_login;
        ev.session_generation = identity.session_generation;
        let line = provenance_for(&ev, &Timeline::new(64)).render();
        assert!(
            line.contains("gateway=49.51.78.184"),
            "the decoded endpoint must appear in the provenance line: {line}"
        );
        assert!(
            line.contains("localEndpoint=127.0.0.1:11111"),
            "the local hop must be distinguishable from the upstream endpoint: {line}"
        );

        // The three endpoints actually observed in live sessions must each survive this path.
        for ip in ["49.51.78.184", "43.153.233.241", "49.51.78.96"] {
            let mut payload = Vec::new();
            put_varint_field(&mut payload, 6, 1);
            put_bytes_field(&mut payload, 13, ip.as_bytes());
            let parsed = crate::moomoo::protocol::parse_global_state_s2c(&payload).unwrap();
            assert_eq!(parsed.qot_svr_ip_addr.as_deref(), Some(ip));
        }
    }

    // --- R: a push failure is not evidence about upstream health ---------------------------
    pub fn r_push_failures_cannot_manufacture_upstream_verdict() {
        // One request failure + several push decode failures must NOT reach the multi-channel
        // threshold. A frame we could not parse proves something about the data or our parser,
        // never about whether the quote gateway is healthy. Counting it would let a parser bug
        // masquerade as an upstream outage.
        let mut ev = evidence(RequestKind::Snapshot, "Network interruption.");
        ev.failing_channels = vec![
            RequestKind::Snapshot,
            RequestKind::Push,
            RequestKind::Push,
            RequestKind::Push,
        ];
        assert_eq!(ev.distinct_failing_channels(), vec![RequestKind::Snapshot]);
        assert_ne!(
            classify_failure(&ev).class,
            FailureClass::UpstreamGatewayFailure,
            "push decode failures must not manufacture the multi-channel upstream pattern"
        );

        // Two genuine request channels PLUS pushes still classify upstream — the pushes neither
        // help nor hinder once the real evidence is present.
        let mut with_real = evidence(RequestKind::Snapshot, "Network interruption.");
        with_real.failing_channels =
            vec![RequestKind::Snapshot, RequestKind::HistoricalBars, RequestKind::Push];
        assert_eq!(classify_failure(&with_real).class, FailureClass::UpstreamGatewayFailure);

        // The classification vocabulary itself.
        assert!(!RequestKind::Push.counts_toward_upstream_attribution());
        assert!(!RequestKind::KeepAlive.counts_toward_upstream_attribution());
        assert!(RequestKind::Snapshot.counts_toward_upstream_attribution());
        assert_eq!(RequestKind::Push.as_str(), "PUSH");
    }

    // --- A: the authoritative endpoint is recorded ----------------------------------------
    pub fn a_gateway_identity_is_captured() {
        let mut tracker = GatewayTracker::default();
        let event = tracker.observe(identity(Some("49.51.78.184"), 1, QuoteLogin::LoggedIn, 1_000));
        assert!(event.is_none(), "the first observation establishes identity, it is not a change");
        let current = tracker.current().expect("identity captured");
        assert_eq!(current.gateway_ip.as_deref(), Some("49.51.78.184"));
        assert_eq!(current.session_generation, SessionGeneration(1));
        assert_eq!(current.quote_login, QuoteLogin::LoggedIn);
        assert_eq!(current.render(), "49.51.78.184");
        assert_eq!(current.local_port, 11111, "the OpenD local endpoint is recorded too");
    }

    // --- B: a real rotation produces exactly one structured event ---------------------------
    pub fn b_gateway_change_emits_exactly_one_event() {
        let mut tracker = GatewayTracker::default();
        tracker.observe(identity(Some("49.51.78.184"), 1, QuoteLogin::LoggedIn, 1_000));
        let change = tracker
            .observe(identity(Some("43.153.233.241"), 2, QuoteLogin::LoggedIn, 5_000))
            .expect("a different endpoint IS a change");
        assert_eq!(change.event, "OPEND_GATEWAY_CHANGED");
        assert_eq!(change.old_gateway, "49.51.78.184");
        assert_eq!(change.new_gateway, "43.153.233.241");
        assert_eq!(change.session_generation, SessionGeneration(2));
        assert_eq!(change.quote_login, QuoteLogin::LoggedIn);
        let line = change.render();
        for token in ["OPEND_GATEWAY_CHANGED", "oldGateway=", "newGateway=", "timestamp=", "sessionGeneration=", "quoteLoginState="] {
            assert!(line.contains(token), "change event must carry {token}: {line}");
        }
        assert_eq!(tracker.changes(), 1);
    }

    // --- C: a stable endpoint is silent (no heartbeat flood) --------------------------------
    pub fn c_repeated_same_gateway_emits_nothing() {
        let mut tracker = GatewayTracker::default();
        let mut emitted = 0usize;
        for i in 0..500 {
            // Same endpoint, new session generation each time — still not a gateway change.
            let ev = tracker.observe(identity(Some("49.51.78.96"), i, QuoteLogin::LoggedIn, i as i64));
            if ev.is_some() {
                emitted += 1;
            }
        }
        assert_eq!(emitted, 0, "500 observations of one endpoint must produce zero events");
        assert_eq!(tracker.changes(), 0);
        assert_eq!(tracker.observations(), 500, "observations are still counted for observability");
    }

    // --- D/E/F: provenance is attached to each relevant operation class ---------------------
    pub fn d_history_failure_carries_gateway_provenance() {
        let timeline = Timeline::new(64);
        let ev = evidence(RequestKind::HistoricalBars, "Moomoo connection read error: connection reset");
        let line = provenance_for(&ev, &timeline).render();
        for token in ["gateway=49.51.78.184", "requestType=HISTORY", "symbol=SPY", "capability=historicalBars", "sessionGeneration=7", "quoteLoginState=LOGGED_IN"] {
            assert!(line.contains(token), "history provenance must carry {token}: {line}");
        }
    }

    pub fn e_subscription_failure_carries_gateway_provenance() {
        let timeline = Timeline::new(64);
        let mut ev = evidence(RequestKind::Subscription, "provider rejected subscription");
        ev.subscription_rejected = true;
        let classification = classify_failure(&ev);
        assert_eq!(classification.class, FailureClass::SubscriptionRejection);
        let line = provenance_for(&ev, &timeline).render();
        for token in ["gateway=49.51.78.184", "requestType=SUBSCRIPTION", "SUBSCRIPTION_REJECTION"] {
            assert!(line.contains(token), "subscription provenance must carry {token}: {line}");
        }
    }

    pub fn f_snapshot_failure_carries_gateway_provenance() {
        let timeline = Timeline::new(64);
        let ev = evidence(RequestKind::Snapshot, "Moomoo gateway closed the connection");
        let line = provenance_for(&ev, &timeline).render();
        for token in ["gateway=49.51.78.184", "requestType=SNAPSHOT", "marketSession=RTH", "entitlement=REALTIME"] {
            assert!(line.contains(token), "snapshot provenance must carry {token}: {line}");
        }
    }

    // --- G: the rolling window is correct ---------------------------------------------------
    pub fn g_rolling_request_counts_are_correct() {
        let base = 1_000_000i64;
        let mut window = RequestRateWindow::new(REQUEST_EVENT_CAP);
        // 5 history + 3 snapshot + 4 subscription, all inside the window.
        for _ in 0..5 {
            window.note(base, RequestKind::HistoricalBars);
        }
        for _ in 0..3 {
            window.note(base + 100, RequestKind::Snapshot);
        }
        for _ in 0..4 {
            window.note(base + 200, RequestKind::Subscription);
        }
        let counts = window.counts_at(base + 1_000);
        assert_eq!(counts.history, 5);
        assert_eq!(counts.snapshot, 3);
        assert_eq!(counts.subscription, 4);
        assert_eq!(counts.total, 12);
        assert_eq!(counts.quota_relevant, 8, "history + snapshot consume the historical quota");
        assert_eq!(counts.window_ms, REQUEST_WINDOW_MS);

        // An event older than the window must fall out.
        window.note(base + 40_000, RequestKind::HistoricalBars);
        let later = window.counts_at(base + 40_000);
        assert_eq!(later.history, 1, "the original history requests aged out");
        assert_eq!(later.snapshot, 0);
        assert_eq!(later.subscription, 0);
        assert_eq!(later.total, 1);
    }

    // --- H: the timeline cannot grow indefinitely -------------------------------------------
    pub fn h_timeline_is_bounded() {
        let mut timeline = Timeline::new(256);
        for i in 0..10_000i64 {
            timeline.push(TimelineEvent {
                at_ms: i,
                kind: "RPC_FAILED",
                detail: format!("e{i}"),
                session_generation: SessionGeneration(1),
                gateway_ip: Some("49.51.78.184".to_string()),
            });
        }
        assert!(timeline.len() <= 256, "ring buffer must never exceed its capacity");
        assert_eq!(timeline.len(), 256);
        assert!(timeline.dropped() > 0, "overflow must be accounted for, not silently lost");
        // The NEWEST entries survive; the oldest are the ones evicted.
        let window = timeline.window(9_999, 30_000, 30_000);
        assert!(!window.is_empty());
        assert_eq!(window.last().unwrap().detail, "e9999", "newest event retained");
        assert_eq!(window.first().unwrap().at_ms, 10_000 - 256, "oldest 256 retained");
        assert!(
            window.iter().all(|e| e.at_ms != 0),
            "the very first event was evicted, so the buffer really is a ring"
        );
        // A bounded window still answers the question the buffer exists for: reconstruct the
        // 30s that led to a failure at t=9999 without retaining the whole session.
        let lead_up = timeline.window(9_999, 30_000, 0);
        assert_eq!(lead_up.len(), 256, "the 30s before the failure is fully reconstructible");
        assert!(lead_up.iter().all(|e| e.at_ms <= 9_999));
    }

    // --- I: quote login failure is its own class --------------------------------------------
    pub fn i_quote_login_failure_is_separate() {
        let mut ev = evidence(RequestKind::Snapshot, "OpenD quote session not logged in");
        ev.quote_login = QuoteLogin::LoggedOut;
        let classification = classify_failure(&ev);
        assert_eq!(classification.class, FailureClass::QuoteLoginFailure);
        assert_eq!(classification.basis, Basis::Observed);
        assert_ne!(classification.class, FailureClass::UpstreamGatewayFailure);
    }

    // --- J: local OpenD unavailable is its own class ----------------------------------------
    pub fn j_local_opend_unavailable_is_separate() {
        let mut ev = evidence(RequestKind::Snapshot, "Cannot reach Moomoo OpenD gateway at 127.0.0.1:11111");
        ev.local_gateway_reachable = false;
        let classification = classify_failure(&ev);
        assert_eq!(classification.class, FailureClass::LocalOpenDUnavailable);
        assert_eq!(classification.basis, Basis::Observed);
        assert_ne!(classification.class, FailureClass::UpstreamGatewayFailure);
    }

    // --- K: a bare "Network interruption." must NOT become an upstream verdict ---------------
    pub fn k_generic_interruption_is_not_called_upstream() {
        let ev = evidence(RequestKind::HistoricalBars, "Network interruption.");
        let classification = classify_failure(&ev);
        assert_ne!(
            classification.class,
            FailureClass::UpstreamGatewayFailure,
            "one failing channel is not evidence of upstream gateway failure"
        );
        assert_eq!(classification.class, FailureClass::NetworkTransportFailure);

        // Same for an UNKNOWN endpoint: with nothing identified there is nothing to attribute to.
        let mut unknown_gw = evidence(RequestKind::Snapshot, "Network interruption.");
        unknown_gw.gateway_ip = None;
        assert_ne!(classify_failure(&unknown_gw).class, FailureClass::UpstreamGatewayFailure);

        // The decisive case: MULTIPLE channels failing against an endpoint we never identified.
        // This is the scenario that must not be attributed to "the upstream gateway" — no gateway
        // was ever named, so blaming one would be inventing the very fact the report asserts.
        let mut unidentified_multi = evidence(RequestKind::Snapshot, "Network interruption.");
        unidentified_multi.gateway_ip = None;
        unidentified_multi.failing_channels =
            vec![RequestKind::Snapshot, RequestKind::HistoricalBars, RequestKind::Subscription];
        let classification = classify_failure(&unidentified_multi);
        assert_ne!(
            classification.class,
            FailureClass::UpstreamGatewayFailure,
            "an unidentified endpoint must never receive an upstream verdict"
        );
        assert_eq!(classification.class, FailureClass::NetworkTransportFailure);

        // Same with a gateway that is Some but EMPTY — not a usable identity either.
        let mut empty_gw = evidence(RequestKind::Snapshot, "Network interruption.");
        empty_gw.gateway_ip = Some(String::new());
        empty_gw.failing_channels = vec![RequestKind::Snapshot, RequestKind::HistoricalBars];
        assert_ne!(classify_failure(&empty_gw).class, FailureClass::UpstreamGatewayFailure);

        // And for an endpoint that was rotating in the same window — that is a transition, not a
        // degraded endpoint.
        let mut rotating = evidence(RequestKind::Snapshot, "Network interruption.");
        rotating.gateway_changed_recently = true;
        rotating.failing_channels = vec![RequestKind::Snapshot, RequestKind::Subscription];
        assert_ne!(classify_failure(&rotating).class, FailureClass::UpstreamGatewayFailure);
    }

    // --- L: an old generation cannot contaminate current health -----------------------------
    pub fn l_stale_generation_cannot_contaminate_health() {
        let current = SessionGeneration(9);
        let stale = SessionGeneration(8);
        assert!(
            !affects_current_health(stale, current),
            "a failure from a dead session must not fault the live one"
        );
        assert!(affects_current_health(current, current), "the current generation does count");
        assert!(
            affects_current_health(SessionGeneration(10), current),
            "a newer failure is never stale"
        );
        // The marker must reach the rendered record, so a stale line cannot be mistaken for a
        // fault of the session that is live now.
        let mut ev = evidence(RequestKind::Snapshot, "Network interruption.");
        ev.session_generation = stale;
        let mut provenance = provenance_for(&ev, &Timeline::new(64));
        provenance.stale_session = !affects_current_health(stale, current);
        let line = provenance.render();
        assert!(line.contains("staleSession=true"), "stale failures must be marked: {line}");
        provenance.stale_session = false;
        assert!(provenance.render().contains("staleSession=false"));
    }

    // --- M: the correlated multi-channel pattern, the actual D19 hypothesis -----------------
    pub fn m_multi_channel_on_stable_gateway_is_upstream_evidence() {
        let mut ev = evidence(RequestKind::Snapshot, "Network interruption.");
        // The observed signature: one endpoint, snapshot + history + ALL subscriptions fail.
        ev.failing_channels = vec![
            RequestKind::Snapshot,
            RequestKind::HistoricalBars,
            RequestKind::Subscription,
            RequestKind::Subscription,
            RequestKind::Subscription,
        ];
        let classification = classify_failure(&ev);
        assert_eq!(classification.class, FailureClass::UpstreamGatewayFailure);
        assert_eq!(classification.basis, Basis::EvidenceOnly);
        assert!(
            classification.evidence.iter().any(|e| e.contains("correlation only")),
            "an upstream verdict must carry its own caveat"
        );
    }

    // --- N: upstream can never be reported as proven ----------------------------------------
    pub fn n_upstream_is_never_claimed_as_proven() {
        // Drive many shapes of evidence; whenever the class is upstream the basis must be
        // EvidenceOnly. Causation is not observable from a client.
        let mut shapes = Vec::new();
        for channels in [
            vec![RequestKind::Snapshot, RequestKind::HistoricalBars],
            vec![RequestKind::Subscription, RequestKind::Snapshot, RequestKind::HistoricalBars],
            vec![RequestKind::Other, RequestKind::Snapshot],
        ] {
            let mut ev = evidence(RequestKind::Snapshot, "Network interruption.");
            ev.failing_channels = channels;
            shapes.push(classify_failure(&ev));
        }
        for classification in shapes {
            if classification.class == FailureClass::UpstreamGatewayFailure {
                assert_eq!(
                    classification.basis,
                    Basis::EvidenceOnly,
                    "upstream failure must never be reported as Observed/proven"
                );
            }
        }
    }

    // --- O: every protocol id the app can send is classified -------------------------------
    pub fn o_request_kind_maps_every_protocol_id() {
        assert_eq!(request_kind_for_proto(3001), RequestKind::Subscription);
        assert_eq!(request_kind_for_proto(3006), RequestKind::HistoricalBars);
        assert_eq!(request_kind_for_proto(3103), RequestKind::HistoricalBars);
        assert_eq!(request_kind_for_proto(3203), RequestKind::Snapshot);
        assert_eq!(request_kind_for_proto(1001), RequestKind::Handshake);
        assert_eq!(request_kind_for_proto(1002), RequestKind::Handshake);
        assert_eq!(request_kind_for_proto(3003), RequestKind::Handshake);
        assert_eq!(request_kind_for_proto(1004), RequestKind::KeepAlive);
        assert_eq!(request_kind_for_proto(9999), RequestKind::Other);
        // Keepalives must not pollute the historical-quota signal.
        assert!(!RequestKind::KeepAlive.consumes_historical_quota());
        assert!(RequestKind::HistoricalBars.consumes_historical_quota());
        assert!(RequestKind::Snapshot.consumes_historical_quota());
        // Rendering an unknown endpoint must be visibly "unknown", never blank.
        assert_eq!(identity(None, 1, QuoteLogin::Unknown, 0).render(), "unknown");
    }

    // --- P: the multi-channel signature is real, not assumed ---------------------------------
    pub fn p_failure_channel_window_distinguishes_one_from_many() {
        let base = 1_000_000i64;
        let mut recent = RecentFailures::new(64);
        // A lone history failure: one channel.
        recent.note(base, RequestKind::HistoricalBars);
        assert_eq!(recent.distinct_since(base, REQUEST_WINDOW_MS).len(), 1);

        // The observed D19 signature: history + snapshot + every subscription.
        recent.note(base + 10, RequestKind::Snapshot);
        for _ in 0..5 {
            recent.note(base + 20, RequestKind::Subscription);
        }
        let channels = recent.distinct_since(base + 20, REQUEST_WINDOW_MS);
        assert_eq!(channels.len(), 3, "duplicates collapse: 5 sub failures are ONE channel");

        // Old failures age out, so a stale multi-channel pattern cannot inflate a later verdict.
        let mut later = RecentFailures::new(64);
        later.note(base, RequestKind::Snapshot);
        later.note(base + 1, RequestKind::HistoricalBars);
        assert_eq!(later.distinct_since(base + 1, REQUEST_WINDOW_MS).len(), 2);
        assert_eq!(later.distinct_since(base + 60_000, REQUEST_WINDOW_MS).len(), 0);

        // Bounded: a failure storm cannot grow it without limit.
        let mut storm = RecentFailures::new(64);
        for i in 0..5_000i64 {
            storm.note(base + i, RequestKind::Snapshot);
        }
        assert!(storm.retained() <= 64, "failure window must stay bounded under a storm");
    }
}