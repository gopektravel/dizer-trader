// Paper Party - Webull historical-bars request scheduler.
//
// WHY THIS EXISTS
//
// The original design was a single process-wide `tokio::Mutex<Option<Instant>>` that each
// bars request locked, slept inside, and released. That is a *rate gate*, not a scheduler.
// It correctly enforced "no two bars requests start within N ms of each other", but it had
// three properties that made the app slow in ways the gate itself did not explain:
//
//   1. NO PRIORITY. Queue position was decided at gate-entry by whoever grabbed the mutex
//      first. A 10,000-bar DEEP walk (nine paced pages) could therefore sit AHEAD of a newly
//      requested FAST chart paint, and the paint waited for the backfill's last page.
//   2. NO CANCELLATION. A caller that gave up (the manager's seed timeout) left its Rust
//      future running. That future kept re-entering the gate for each remaining page, so
//      ABANDONED work kept consuming rate-limit slots that current work needed.
//   3. THE MUTEX WAS HELD ACROSS THE SLEEP. Any waiter was blocked for the full spacing
//      even when its own priority should have let it go first.
//
// This module replaces the gate with an explicit queue + dispatcher:
//
//   * Requests register as waiters carrying a CLASS (FastPaint outranks DeepEnrichment).
//   * Exactly ONE dispatcher runs at a time; it re-picks the highest-priority waiter every
//     time it is woken, so a FAST request arriving mid-wait DISPLACES a queued DEEP waiter.
//   * SPACING IS NEVER BYPASSED. Admission times are still at least `spacing` apart, so the
//     published Webull limit (one bars request per interval per app key) is respected
//     exactly as before. Priority only decides ORDER, never RATE.
//   * Every waiter can be CANCELLED through an `Arc<AtomicBool>`, checked both while queued
//     and immediately before admission, so cancelled work never consumes a slot at all.
//
// An in-progress HTTP call is deliberately NOT preemptible - a request already on the wire
// must be allowed to finish so the connection stays usable. Only QUEUED work yields. That is
// exactly the guarantee the caller needs: "queued DEEP work must yield to newly-arriving
// FAST work".

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::{oneshot, Notify};

/// Which paint path a bars request belongs to.
///
/// `Ord` is deliberately `DeepEnrichment < FastPaint` so the queue can simply sort by class
/// descending and get highest-priority-first ordering for free.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug, Hash)]
pub enum BarsRequestClass {
    /// Background enrichment: a 10,000-bar multi-day walk that refines an already-painted
    /// chart. Never blocks a paint; yields to any newer request of any class.
    DeepEnrichment = 0,
    /// Latency-sensitive: the selected ticker's first paint, or recovery of the canonical
    /// series. Preempts QUEUED deep work.
    FastPaint = 1,
}

impl Default for BarsRequestClass {
    /// Defaults to `FastPaint`. An unclassified request must be treated as user-visible work:
    /// guessing "background" here would silently push a real chart paint behind a long
    /// backfill, which is the exact failure this scheduler exists to prevent.
    fn default() -> Self {
        Self::FastPaint
    }
}

impl BarsRequestClass {
    /// Parses the wire class from the frontend. Anything unrecognised - including a missing
    /// or malformed value - is treated as `FastPaint`.
    ///
    /// The bias is deliberate: this classification exists to STOP slow background work from
    /// delaying a user-visible paint. If we cannot prove a request is background work, we
    /// must not let it be deprioritised, or a parsing slip would silently push a real chart
    /// request to the back of the queue.
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "deep" | "deepenrichment" | "background" | "backfill" => Self::DeepEnrichment,
            _ => Self::FastPaint,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::DeepEnrichment => "deep",
            Self::FastPaint => "fast",
        }
    }
}

/// A granted admission slot. Holding it means the caller MAY start one HTTP request now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BarsPermit {
    /// How long this request waited in the queue before being admitted. This is the
    /// `queueWaitMs` metric: it isolates scheduling delay from provider latency, which is
    /// what makes "slow history" diagnosable instead of merely slow.
    pub queue_wait: Duration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BarsGateError {
    /// The caller gave up before a slot was granted. No rate-limit slot was consumed.
    Cancelled,
}

struct Waiter {
    seq: u64,
    class: BarsRequestClass,
    /// When this request entered the queue. The difference against admission time is the
    /// scheduling delay, reported separately from provider latency.
    queued_at: Instant,
    cancel: Option<Arc<AtomicBool>>,
    tx: Option<oneshot::Sender<Result<BarsPermit, BarsGateError>>>,
}

impl Waiter {
    fn is_cancelled(&self) -> bool {
        self.cancel
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
    }

    /// Delivers `outcome` exactly once. A waiter whose receiver is already gone (its caller
    /// timed out and dropped the future) simply loses the send; the slot accounting has
    /// already been done by the dispatcher, which is why `cancel` must be set by the caller
    /// before it drops, rather than inferred here.
    fn settle(mut self, outcome: Result<BarsPermit, BarsGateError>) {
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(outcome);
        }
    }
}

struct QueueState {
    next_seq: u64,
    pending: VecDeque<Waiter>,
    /// Earliest instant at which the next request may START. `None` before first use.
    next_start: Option<Instant>,
    spacing: Duration,
    /// True while some caller is inside `dispatch`. Guarantees a single dispatcher, so two
    /// callers can never both believe they are next in line.
    dispatching: bool,
    /// True while the dispatcher holds a chosen-but-not-yet-admitted waiter. That waiter is
    /// still waiting for a slot (see `waiting_len`) and can still be displaced.
    chosen_waiting: bool,
}

impl QueueState {
    fn new() -> Self {
        Self {
            next_seq: 0,
            pending: VecDeque::new(),
            next_start: None,
            spacing: Duration::from_millis(1_050),
            dispatching: false,
            chosen_waiting: false,
        }
    }

    /// Highest class first; FIFO within a class.
    fn take_best(&mut self) -> Option<Waiter> {
        let mut best_index = 0usize;
        for (index, waiter) in self.pending.iter().enumerate() {
            let best = &self.pending[best_index];
            if waiter.class > best.class || (waiter.class == best.class && waiter.seq < best.seq)
            {
                best_index = index;
            }
        }
        self.pending.remove(best_index)
    }

    /// Highest class in the queue, or `None` when empty. Used to decide whether a newly
    /// arriving request justifies displacing the current choice.
    fn best_class(&self) -> Option<BarsRequestClass> {
        self.pending.iter().map(|waiter| waiter.class).max()
    }
}

/// Process-wide bars scheduler.
///
/// One instance is shared by every bars request so pacing stays process-wide (Webull's limit
/// is per app key, not per connection), exactly as the original static pacer was.
pub struct BarsScheduler {
    state: Mutex<QueueState>,
    /// Woken on: new waiter registered, waiter cancelled. The dispatcher re-picks on wake,
    /// which is what lets FAST displace a DEEP waiter that was already being waited on.
    admit: Notify,
}

impl Default for BarsScheduler {
    fn default() -> Self {
        Self::new()
    }
}

impl BarsScheduler {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(QueueState::new()),
            admit: Notify::new(),
        }
    }

    /// Waits for an admission slot, then returns a permit the caller may use for ONE HTTP
    /// request.
    ///
    /// `cancel` is polled while queued and again immediately before admission. If it is set
    /// the caller is released WITHOUT consuming a slot, which is what stops abandoned work
    /// from continuing to occupy the shared rate budget.
    pub async fn admit(
        &self,
        spacing: Duration,
        class: BarsRequestClass,
        cancel: Option<Arc<AtomicBool>>,
    ) -> Result<BarsPermit, BarsGateError> {
        let (tx, rx) = oneshot::channel();
        let becomes_dispatcher = {
            let mut state = self.lock();
            state.spacing = spacing;
            let seq = state.next_seq;
            state.next_seq += 1;
            state.pending.push_back(Waiter {
                seq,
                class,
                queued_at: Instant::now(),
                cancel,
                tx: Some(tx),
            });
            if state.dispatching {
                false
            } else {
                state.dispatching = true;
                true
            }
        };

        if becomes_dispatcher {
            self.dispatch().await;
        }

        match rx.await {
            Ok(outcome) => outcome,
            // The dispatcher dropped our sender without settling us. The only path that
            // does this is a panic; treat it as cancellation rather than inventing a permit.
            Err(_) => Err(BarsGateError::Cancelled),
        }
    }

    /// Cancels every queued waiter carrying `flag`, and wakes the dispatcher so it can
    /// release them promptly instead of serving them out of turn.
    pub fn cancel(&self, flag: &Arc<AtomicBool>) {
        flag.store(true, Ordering::Release);
        self.admit.notify_waiters();
    }

    /// Queued (not yet admitted) requests, newest last. Test/diagnostic surface only.
    pub fn queued_len(&self) -> usize {
        self.lock().pending.len()
    }

    /// Everything still WAITING for an admission slot, including the request the dispatcher
    /// has already chosen but not yet started.
    ///
    /// A chosen waiter holds no permit and has consumed no rate-limit slot, so from the
    /// caller's point of view it is still queued - and it is still DISPLACEABLE, which is
    /// exactly what lets a newly arriving FAST request overtake it. `queued_len` alone would
    /// report zero for the whole spacing sleep and hide that window.
    pub fn waiting_len(&self) -> usize {
        let state = self.lock();
        state.pending.len() + usize::from(state.chosen_waiting)
    }

    /// Queued requests by class label, e.g. `fast=1 deep=3`. Test/diagnostic surface only.
    pub fn queued_by_class(&self) -> (usize, usize) {
        let state = self.lock();
        let fast = state
            .pending
            .iter()
            .filter(|w| w.class == BarsRequestClass::FastPaint)
            .count();
        (fast, state.pending.len() - fast)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, QueueState> {
        // A poisoned queue means some caller panicked while holding it. Recovering the data
        // is strictly better than panicking every future bars request in the process. The
        // `dispatching` flag needs no repair here: it is owned by `DispatchGuard`, whose
        // `Drop` re-arms it even when the dispatcher unwinds, so it cannot get stuck high.
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    async fn dispatch(&self) {
        // Guarantees the dispatch flag is released on EVERY exit path, including a panic
        // part-way through the loop. Without this a single panic would leave `dispatching`
        // permanently true: no waiter would ever be admitted again, and every future bars
        // request in the process would hang.
        let _guard = DispatchGuard { scheduler: self };

        loop {
            // --- Pick the highest-priority waiter, re-picking on every wakeup. ---------
            let waiter = {
                let mut state = self.lock();
                // Sweep every already-cancelled waiter, wherever it sits: a cancelled
                // request must never be admitted just because a lower-priority waiter
                // happens to be ahead of it in the queue.
                let mut cancelled = Vec::new();
                let mut kept = VecDeque::with_capacity(state.pending.len());
                while let Some(w) = state.pending.pop_front() {
                    if w.is_cancelled() {
                        cancelled.push(w);
                    } else {
                        kept.push_back(w);
                    }
                }
                for w in cancelled {
                    w.settle(Err(BarsGateError::Cancelled));
                }
                state.pending = kept;

                match state.take_best() {
                    Some(waiter) => {
                        // Fully inside `settle` is outside the queue, but it is still waiting
                        // for a slot, so `waiting_len` must keep counting it.
                        state.chosen_waiting = true;
                        waiter
                    }
                    None => return,
                }
            };

            // --- Respect the rate limit. ---------------------------------------------
            // Captured before `waiter` is consumed by `settle`, so the reported queue delay
            // is real even on the admit path.
            let queued_at = waiter.queued_at;
            let started_at = Instant::now();
            let earliest = self.lock().next_start;
            let mut chosen = true;
            if let Some(earliest) = earliest {
                if let Some(remaining) = earliest.checked_duration_since(started_at) {
                    if !remaining.is_zero() {
                        // Only a STRICTLY HIGHER class is allowed to displace the current
                        // choice. Equal-class requests keep strict FIFO, and a DEEP request
                        // can never displace a FAST one.
                        //
                        // Note what is deliberately NOT used here: `Notify::notified()` is
                        // stored by `notify_waiters()` only if a waiter is ALREADY parked,
                        // so a wake can be lost in the window between "the queue was checked"
                        // and "the reversible sleep is armed". Priority must not depend on
                        // that race - a paint that lost the race would silently queue behind
                        // a backfill, which is the exact defect being fixed. A bounded poll
                        // over the queue makes displacement deterministic for a cost the
                        // spacing itself dwarfs.
                        let mut displaced = false;
                        let poll = Duration::from_millis(10);
                        while started_at.elapsed() < remaining {
                            let higher_priority_waiting = {
                                let state = self.lock();
                                state
                                    .best_class()
                                    .is_some_and(|best| best > waiter.class)
                            };
                            if higher_priority_waiting {
                                displaced = true;
                                break;
                            }
                            let left = remaining.saturating_sub(started_at.elapsed());
                            tokio::time::sleep(left.min(poll)).await;
                        }
                        chosen = !displaced;
                    }
                }
            }
            if !chosen {
                // Re-evaluate from scratch: put this waiter back and pick again. FIFO within
                // a class keeps the displaced waiter ahead of any later same-class request,
                // so priority can never starve background work.
                self.requeue(waiter);
                continue;
            }

            // Cancellation is checked AFTER the wait and immediately BEFORE admission, so a
            // caller that gave up during the spacing sleep never consumes a slot.
            if waiter.is_cancelled() {
                waiter.settle(Err(BarsGateError::Cancelled));
                continue;
            }

            {
                let mut state = self.lock();
                // Re-derive `spacing` from the most recent registrant so a change of
                // environment (sandbox 2,050ms <-> production 1,050ms) takes effect for the
                // very next admission without a restart.
                let spacing = state.spacing;
                state.next_start = Some(Instant::now() + spacing);
                // This waiter now holds a slot, so it is no longer waiting.
                state.chosen_waiting = false;
            }
            waiter.settle(Ok(BarsPermit {
                queue_wait: started_at.saturating_duration_since(queued_at),
            }));
        }
    }

    fn requeue(&self, waiter: Waiter) {
        let mut state = self.lock();
        state.pending.push_back(waiter);
        state.chosen_waiting = false;
    }
}

/// Releases the dispatch flag on every exit from `dispatch`, including a panic.
///
/// Without this, one panic inside the dispatch loop would leave `dispatching` stuck high:
/// no waiter would ever be admitted again and every future bars request would hang until
/// process restart. That is a strictly worse failure than the panic itself.
struct DispatchGuard<'a> {
    scheduler: &'a BarsScheduler,
}

impl Drop for DispatchGuard<'_> {
    fn drop(&mut self) {
        // One lock acquisition, so there is no window in which a waiter can observe
        // `dispatching == false` while still sitting in the queue we are about to drain.
        let stranded: Vec<Waiter> = {
            let mut state = self.scheduler.lock();
            state.dispatching = false;
            state.pending.drain(..).collect()
        };
        // Anything still queued is stranded, so release it as cancelled rather than leaving
        // callers awaiting a oneshot that nobody will ever settle.
        for waiter in stranded {
            waiter.settle(Err(BarsGateError::Cancelled));
        }
    }
}

/// Process-wide scheduler instance.
static BARS_SCHEDULER: std::sync::OnceLock<Arc<BarsScheduler>> = std::sync::OnceLock::new();

pub fn scheduler() -> &'static Arc<BarsScheduler> {
    BARS_SCHEDULER.get_or_init(|| Arc::new(BarsScheduler::new()))
}

/// True when `cancel` is set. Cheap enough to call on every page of a long walk.
pub fn is_cancelled(cancel: &Option<Arc<AtomicBool>>) -> bool {
    cancel
        .as_ref()
        .is_some_and(|flag| flag.load(Ordering::Acquire))
}

// ---------------------------------------------------------------------------
// Conformance checks
// ---------------------------------------------------------------------------
//
// These live in a normal (non-`cfg(test)`) module for two reasons:
//
//   1. The Rust TEST HARNESS for this crate cannot execute on this machine - the
//      tauri-linked test binary aborts with `0xc0000139 STATUS_ENTRYPOINT_NOT_FOUND`
//      before a single test runs. Shipping a scheduler on the strength of "it compiles" is
//      exactly the failure mode this project is trying to eliminate, so the checks are
//      executed for real from the standalone `bars_scheduler_conformance` binary.
//   2. tokio's current-thread scheduler wakes newly spawned tasks in LIFO order, so tests
//      that simply spawn N tasks and assert on arrival order are measuring the RUNTIME's
//      task ordering, not the queue's. Every check below therefore sequences its own
//      registrations explicitly and uses a generous spacing, so the assertion is about the
//      scheduler and nothing else.
//
// Every wait is BOUNDED, so a regression fails loudly instead of hanging.

pub mod conformance {
    use super::*;
    use futures_util::future::BoxFuture;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

    /// Records admission order and the gap between consecutive admissions.
    ///
    /// The gap is measured at the moment of admission and written together with the label,
    /// so the assertion never depends on a task having been scheduled after recording - which
    /// previously let the "rate limit" check read an empty gap list and pass vacuously.
    #[derive(Default)]
    struct Trace {
        admissions: Mutex<Vec<(&'static str, Option<u64>)>>,
        last_start: Mutex<Option<Instant>>,
    }

    impl Trace {
        /// Records one admission. `gap_ms` is the time since the previous admission, or
        /// `None` for the first.
        fn record(&self, label: &'static str) {
            let now = Instant::now();
            let gap = {
                let mut last = self.last_start.lock().unwrap();
                let gap = last.map(|previous| now.duration_since(previous).as_millis() as u64);
                *last = Some(now);
                gap
            };
            self.admissions.lock().unwrap().push((label, gap));
        }

        fn order(&self) -> Vec<&'static str> {
            self.admissions
                .lock()
                .unwrap()
                .iter()
                .map(|(label, _)| *label)
                .collect()
        }

        fn min_gap_ms(&self) -> Option<u64> {
            self.admissions
                .lock()
                .unwrap()
                .iter()
                .filter_map(|(_, gap)| *gap)
                .min()
        }
    }

    /// Sleep helper that keeps every check bounded.
    async fn settle(ms: u64) {
        tokio::time::sleep(Duration::from_millis(ms)).await;
    }

    /// Spawns one admission and reports a monotonic ticket when it is admitted.
    fn admit_task(
        scheduler: Arc<BarsScheduler>,
        spacing: Duration,
        class: BarsRequestClass,
        label: &'static str,
        trace: Arc<Trace>,
        ticket: Arc<AtomicUsize>,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let permit = scheduler.admit(spacing, class, None).await;
            let _ = permit.expect("waiter must be admitted");
            ticket.fetch_add(1, AtomicOrdering::SeqCst);
            trace.record(label);
        })
    }

    /// THE headline guarantee: a chart paint must overtake queued background work.
    ///
    /// Sequencing is explicit. `deep_first` takes the very first (free) slot. `deep_queued`
    /// then registers and enters the spacing sleep, so the rate window is genuinely CLOSED
    /// and it is genuinely QUEUED - it has not been admitted and holds no permit. `fast`
    /// registers during that sleep, which is exactly when the old single-mutex gate would
    /// have made the paint wait behind the backfill.
    pub async fn deep_queue_does_not_delay_a_later_fast_request() {
        let scheduler = Arc::new(BarsScheduler::new());
        let trace = Arc::new(Trace::default());
        let ticket = Arc::new(AtomicUsize::new(0));
        // Long enough that the dispatcher's sleep is unambiguously in progress when the
        // FAST request arrives, so the check cannot race.
        let spacing = Duration::from_millis(300);

        let deep_first = admit_task(
            scheduler.clone(),
            spacing,
            BarsRequestClass::DeepEnrichment,
            "deep_first",
            trace.clone(),
            ticket.clone(),
        );
        // Wait for the first admission so the rate window is guaranteed CLOSED.
        let deadline = Instant::now() + Duration::from_secs(5);
        while ticket.load(AtomicOrdering::SeqCst) == 0 {
            assert!(Instant::now() < deadline, "deep_first was never admitted");
            settle(1).await;
        }

        let deep_queued = admit_task(
            scheduler.clone(),
            spacing,
            BarsRequestClass::DeepEnrichment,
            "deep_queued",
            trace.clone(),
            ticket.clone(),
        );
        // Let it register and enter its spacing sleep.
        settle(30).await;
        assert!(
            scheduler.waiting_len() >= 1,
            "deep_queued should be waiting in the queue before the paint arrives"
        );

        let fast = admit_task(
            scheduler.clone(),
            spacing,
            BarsRequestClass::FastPaint,
            "fast",
            trace.clone(),
            ticket.clone(),
        );
        settle(30).await;
        assert!(
            scheduler.waiting_len() >= 1,
            "the paint must be queued too (it still cannot start until the window opens)"
        );

        deep_first.await.unwrap();
        deep_queued.await.unwrap();
        fast.await.unwrap();

        assert_eq!(
            trace.order(),
            vec!["deep_first", "fast", "deep_queued"],
            "a queued FAST paint must overtake DEEP work that was queued before it"
        );
    }

    /// Priority reorders the queue; it must NEVER change the RATE.
    ///
    /// A FAST request arriving mid-window still waits for that window - priority buys
    /// position, not throughput. Bypassing the limit here would trade a slow chart for a
    /// provider-side rate-limit failure, which is strictly worse.
    pub async fn priority_does_not_bypass_the_rate_limit() {
        let scheduler = Arc::new(BarsScheduler::new());
        let trace = Arc::new(Trace::default());
        let ticket = Arc::new(AtomicUsize::new(0));
        let spacing = Duration::from_millis(200);

        let first = admit_task(
            scheduler.clone(),
            spacing,
            BarsRequestClass::DeepEnrichment,
            "deep",
            trace.clone(),
            ticket.clone(),
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while ticket.load(AtomicOrdering::SeqCst) == 0 {
            assert!(Instant::now() < deadline, "the first admission never happened");
            settle(1).await;
        }
        let second = admit_task(
            scheduler.clone(),
            spacing,
            BarsRequestClass::FastPaint,
            "fast",
            trace.clone(),
            ticket.clone(),
        );
        first.await.unwrap();
        second.await.unwrap();

        assert_eq!(trace.order(), vec!["deep", "fast"]);
        // Give the tracing task a moment, then check the recorded gap.
        settle(5).await;
        let min_gap = trace
            .min_gap_ms()
            .expect("two admissions must have been recorded");
        assert!(
            min_gap >= 150,
            "a FAST request must still respect the spacing; observed min gap {min_gap}ms \
             (spacing was {spacing:?})"
        );
    }

    /// FIFO within one class: priority must not become starvation.
    pub async fn fifo_is_preserved_within_a_single_class() {
        // Exercised directly against the queue, with no task scheduling in the way, so the
        // assertion is about ordering and cannot be perturbed by tokio's wake order.
        let mut state = QueueState::new();
        for seq in 0..5u64 {
            state.pending.push_back(Waiter {
                seq,
                class: BarsRequestClass::DeepEnrichment,
                queued_at: Instant::now(),
                cancel: None,
                tx: None,
            });
        }
        let mut admitted = Vec::new();
        while let Some(waiter) = state.take_best() {
            admitted.push(waiter.seq);
        }
        assert_eq!(
            admitted,
            vec![0, 1, 2, 3, 4],
            "requests of equal class must be admitted in arrival order"
        );
    }

    /// Highest class wins regardless of arrival order, and equal classes stay FIFO.
    pub async fn class_ordering_is_explicit() {
        let mut state = QueueState::new();
        let cases = [
            (0u64, BarsRequestClass::DeepEnrichment),
            (1, BarsRequestClass::DeepEnrichment),
            (2, BarsRequestClass::FastPaint),
        ];
        for (seq, class) in cases {
            state.pending.push_back(Waiter {
                seq,
                class,
                queued_at: Instant::now(),
                cancel: None,
                tx: None,
            });
        }
        let mut admitted = Vec::new();
        while let Some(waiter) = state.take_best() {
            admitted.push(waiter.seq);
        }
        assert_eq!(
            admitted,
            vec![2, 0, 1],
            "the FAST request (seq 2) must be picked first; equal classes keep arrival order"
        );
    }

    /// Cancelling a QUEUED waiter releases it without consuming a rate slot.
    pub async fn cancelled_waiter_never_consumes_a_slot() {
        let scheduler = Arc::new(BarsScheduler::new());
        let spacing = Duration::from_millis(300);
        let flag = Arc::new(AtomicBool::new(false));

        // Close the window with an unrelated admission so the cancelled waiter is definitely
        // QUEUED rather than immediately admitted.
        let ticket = Arc::new(AtomicUsize::new(0));
        let _hog = admit_task(
            scheduler.clone(),
            spacing,
            BarsRequestClass::FastPaint,
            "hog",
            Arc::new(Trace::default()),
            ticket.clone(),
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while ticket.load(AtomicOrdering::SeqCst) == 0 {
            assert!(Instant::now() < deadline, "the rate window never opened");
            settle(1).await;
        }

        let waiter = {
            let scheduler = scheduler.clone();
            let flag = flag.clone();
            tokio::spawn(async move { scheduler.admit(spacing, BarsRequestClass::DeepEnrichment, Some(flag)).await })
        };
        settle(30).await;
        assert!(scheduler.waiting_len() >= 1, "the waiter must be queued");

        scheduler.cancel(&flag);
        let outcome = waiter.await.unwrap();
        assert_eq!(
            outcome,
            Err(BarsGateError::Cancelled),
            "a cancelled waiter must report cancellation, never a permit"
        );
        settle(10).await;
        assert_eq!(
            scheduler.queued_len(),
            0,
            "a cancelled waiter must not remain in the queue"
        );
    }

    /// A request cancelled BEFORE it ever registers must still never be admitted.
    pub async fn already_cancelled_waiter_is_never_admitted() {
        let scheduler = Arc::new(BarsScheduler::new());
        let flag = Arc::new(AtomicBool::new(true));
        let outcome = scheduler
            .admit(Duration::from_millis(40), BarsRequestClass::FastPaint, Some(flag))
            .await;
        assert_eq!(outcome, Err(BarsGateError::Cancelled));
        assert_eq!(
            scheduler.queued_len(),
            0,
            "an already-cancelled request must not occupy the queue"
        );
    }

    /// The dispatcher must be released when its work is finished, or every later request
    /// would hang forever.
    pub async fn dispatch_flag_is_released() {
        let scheduler = Arc::new(BarsScheduler::new());
        let ticket = Arc::new(AtomicUsize::new(0));
        let first = admit_task(
            scheduler.clone(),
            Duration::from_millis(30),
            BarsRequestClass::FastPaint,
            "first",
            Arc::new(Trace::default()),
            ticket.clone(),
        );
        first.await.unwrap();
        let second = admit_task(
            scheduler.clone(),
            Duration::from_millis(30),
            BarsRequestClass::FastPaint,
            "second",
            Arc::new(Trace::default()),
            ticket.clone(),
        );
        // A wedged dispatch flag would leave this join hanging; bound it.
        match tokio::time::timeout(Duration::from_secs(5), second).await {
            Ok(_) => {}
            Err(_) => panic!("the second request never completed: the dispatch flag is stuck"),
        }
        assert_eq!(ticket.load(AtomicOrdering::SeqCst), 2);
    }

    /// Every asynchronous check, for the standalone runner.
    pub fn async_checks() -> Vec<(&'static str, BoxFuture<'static, ()>)> {
        vec![
            (
                "deep_queue_does_not_delay_a_later_fast_request",
                Box::pin(deep_queue_does_not_delay_a_later_fast_request()),
            ),
            (
                "priority_does_not_bypass_the_rate_limit",
                Box::pin(priority_does_not_bypass_the_rate_limit()),
            ),
            (
                "fifo_is_preserved_within_a_single_class",
                Box::pin(fifo_is_preserved_within_a_single_class()),
            ),
            (
                "class_ordering_is_explicit",
                Box::pin(class_ordering_is_explicit()),
            ),
            (
                "cancelled_waiter_never_consumes_a_slot",
                Box::pin(cancelled_waiter_never_consumes_a_slot()),
            ),
            (
                "already_cancelled_waiter_is_never_admitted",
                Box::pin(already_cancelled_waiter_is_never_admitted()),
            ),
            (
                "dispatch_flag_is_released",
                Box::pin(dispatch_flag_is_released()),
            ),
        ]
    }

    /// Synchronous invariants that must hold with no timing at all.
    pub fn sync_checks() -> Vec<(&'static str, Result<(), String>)> {
        let mut out = Vec::new();
        out.push((
            "class_parsing_is_conservative",
            if BarsRequestClass::parse("") == BarsRequestClass::FastPaint
                && BarsRequestClass::parse("nonsense") == BarsRequestClass::FastPaint
                && BarsRequestClass::parse("deep") == BarsRequestClass::DeepEnrichment
                && BarsRequestClass::parse(" BACKGROUND ") == BarsRequestClass::DeepEnrichment
            {
                Ok(())
            } else {
                Err("an unclassifiable request must never be demoted to background".to_string())
            },
        ));
        out.push((
            "fast_outranks_deep",
            if BarsRequestClass::FastPaint > BarsRequestClass::DeepEnrichment {
                Ok(())
            } else {
                Err("FastPaint must outrank DeepEnrichment".to_string())
            },
        ));
        out.push((
            "default_class_is_fast",
            if BarsRequestClass::default() == BarsRequestClass::FastPaint {
                Ok(())
            } else {
                Err("the default class must be FastPaint".to_string())
            },
        ));
        let flag = Arc::new(AtomicBool::new(false));
        let reads_correctly = !is_cancelled(&Some(flag.clone()))
            && !is_cancelled(&None)
            && {
                flag.store(true, Ordering::Release);
                is_cancelled(&Some(flag))
            };
        out.push((
            "is_cancelled_reads_the_flag",
            if reads_correctly {
                Ok(())
            } else {
                Err("cancellation flag is not observed".to_string())
            },
        ));
        out
    }
}

/// Thin `#[tokio::test]` wrappers so `cargo test` exercises the same assertions wherever the
/// test harness is able to run.
#[cfg(test)]
mod tests {
    use super::conformance;

    macro_rules! wrapper {
        ($name:ident) => {
            #[tokio::test]
            async fn $name() {
                conformance::$name().await;
            }
        };
    }

    wrapper!(deep_queue_does_not_delay_a_later_fast_request);
    wrapper!(priority_does_not_bypass_the_rate_limit);
    wrapper!(fifo_is_preserved_within_a_single_class);
    wrapper!(class_ordering_is_explicit);
    wrapper!(cancelled_waiter_never_consumes_a_slot);
    wrapper!(already_cancelled_waiter_is_never_admitted);
    wrapper!(dispatch_flag_is_released);
}