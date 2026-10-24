use std::fmt;

pub const PROTO_FMT_PROTOBUF: u8 = 0;
pub const PROTO_VER: u8 = 0;
pub const HEAD_LEN: usize = 44;
pub const MAX_FRAME_BODY: usize = 4 * 1024 * 1024;

pub const CLIENT_ID: &str = "RsNormal";
pub const CLIENT_VERSION: i64 = 300;

pub mod proto_id {
    pub const INIT_CONNECT: u32 = 1001;
    pub const GET_GLOBAL_STATE: u32 = 1002;
    pub const NOTIFY: u32 = 1003;
    pub const KEEP_ALIVE: u32 = 1004;
    pub const QOT_SUB: u32 = 3001;
    pub const QOT_GET_SUB_INFO: u32 = 3003;
    pub const QOT_UPDATE_BASIC_QOT: u32 = 3005;
    pub const QOT_GET_KL: u32 = 3006;
    pub const QOT_UPDATE_KL: u32 = 3007;
    pub const QOT_UPDATE_TICKER: u32 = 3011;
    pub const QOT_UPDATE_ORDER_BOOK: u32 = 3013;
    pub const QOT_REQUEST_HISTORY_KL: u32 = 3103;
    pub const QOT_GET_SECURITY_SNAPSHOT: u32 = 3203;
}

pub mod market {
    pub const US: i64 = 11;
}

pub mod sub_type {
    pub const BASIC: i64 = 1;
    pub const ORDER_BOOK: i64 = 2;
    pub const TICKER: i64 = 4;
    pub const KL_DAY: i64 = 6;
    pub const KL_5_MIN: i64 = 7;
    pub const KL_1_MIN: i64 = 11;
}

pub mod kl_type {
    pub const _1_MIN: i64 = 1;
    pub const DAY: i64 = 2;
    pub const _5_MIN: i64 = 6;
}

pub mod rehab_type {
    pub const NONE: i64 = 0;
}

pub mod qot_market_state {
    pub const CLOSED: i64 = 6;
    pub const PRE_MARKET_BEGIN: i64 = 8;
    pub const PRE_MARKET_END: i64 = 9;
    pub const AFTER_HOURS_BEGIN: i64 = 10;
    pub const AFTER_HOURS_END: i64 = 11;
    pub const OVERNIGHT: i64 = 37;
}

pub mod ticker_type {
    // Numeric values verified against Futu/moomoo's OFFICIAL `TickerType` enumeration
    // (`py-futu-api/futu/common/constant.py`, which maps each name to its
    // `Qot_Common_pb2.TickerType_*` proto constant). The doc states 32 values; all 32 are
    // listed below in their official order. The names already present in this file matched
    // that ordering exactly, which independently corroborates the numbering.
    pub const UNKNOWN: i64 = 0;
    pub const AUTOMATCH: i64 = 1;
    pub const LATE: i64 = 2;
    pub const NONE_AUTOMATCH: i64 = 3;
    pub const INTER_AUTOMATCH: i64 = 4;
    pub const INTER_NONE_AUTOMATCH: i64 = 5;
    pub const ODD_LOT: i64 = 6;
    pub const AUCTION: i64 = 7;
    pub const BULK: i64 = 8;
    pub const CRASH: i64 = 9;
    pub const CROSS_MARKET: i64 = 10;
    pub const BULK_SOLD: i64 = 11;
    pub const FREE_ON_BOARD: i64 = 12;
    pub const RULE127_OR_155: i64 = 13;
    pub const DELAY: i64 = 14;
    pub const MARKET_CENTER_CLOSE_PRICE: i64 = 15;
    pub const NEXT_DAY: i64 = 16;
    pub const MARKET_CENTER_OPENING: i64 = 17;
    pub const PRIOR_REFERENCE_PRICE: i64 = 18;
    pub const MARKET_CENTER_OPEN_PRICE: i64 = 19;
    pub const SELLER: i64 = 20;
    pub const T: i64 = 21;
    pub const EXTENDED_TRADING_HOURS: i64 = 22;
    pub const CONTINGENT: i64 = 23;
    pub const AVG_PRICE: i64 = 24;
    pub const OTC_SOLD: i64 = 25;
    pub const ODD_LOT_CROSS_MARKET: i64 = 26;
    pub const DERIVATIVELY_PRICED: i64 = 27;
    pub const REOPENING_PRICED: i64 = 28;
    pub const CLOSING_PRICED: i64 = 29;
    pub const COMPREHENSIVE_DELAY_PRICE: i64 = 30;
    pub const OVERSEAS: i64 = 31;
}

/// What a `QOT_UPDATE_TICKER` entry actually IS.
///
/// This distinction is the whole point of the classification: an OpenD Ticker push is not
/// necessarily a TRADE. Measured on a live feed, a large fraction of pushes carried
/// `NONE_AUTOMATCH` — an indicative/reference event, not an execution — and the pipeline was
/// treating every one of them as a tape print.
///
/// `UNKNOWN` is deliberately NOT `EXECUTION`. A ticker type this build does not recognise must
/// never be admitted to the canonical tape: the downside of admitting a non-trade is a
/// fabricated print in Time & Sales and a wrong forming candle, whereas the downside of
/// rejecting one is a missing print that is still preserved in raw diagnostics and counted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TickerKind {
    /// A genuine execution that belongs on the tape.
    Execution,
    /// A real, provider-declared event that is NOT an execution (indicative/auction/reference/
    /// delayed/derived price). Preserved for diagnostics, never a print.
    NonExecution,
    /// A ticker type this build does not know. Fails safe: never a print.
    Unknown,
}

impl TickerKind {
    pub fn as_str(self) -> &'static str {
        match self {
            TickerKind::Execution => "EXECUTION",
            TickerKind::NonExecution => "NON_EXECUTION",
            TickerKind::Unknown => "UNKNOWN",
        }
    }

    pub fn is_execution(self) -> bool {
        matches!(self, TickerKind::Execution)
    }
}

/// Classifies an OpenD `Ticker.ticker_type` against the provider's OWN enum.
///
/// SOURCE OF TRUTH: Futu/moomoo's official `TickerType` enumeration (`py-futu-api`'s
/// `constant.py`, which maps every name to its `Qot_Common_pb2.TickerType_*` proto constant,
/// 32 values) plus the official definitions doc, which states what each value MEANS:
///
///     UNKNOWN              Unknown                                -> not a trade
///     AUTO_MATCH           Regular sale                           -> trade
///     LATE                 Pre-market trade                       -> trade
///     NON_AUTO_MATCH       Non-regular sale                       -> NOT a matched trade
///     INTER_AUTO_MATCH     Regular sale for same broker           -> trade
///     INTER_NON_AUTO_MATCH Non-regular sale for same broker       -> NOT a matched trade
///     ODD_LOT              Odd lot trade                          -> trade
///     AUCTION              Auction trade                          -> auction, not continuous-session
///     BULK                 Bunched trade                          -> trade
///     CRASH                Cash trade                             -> trade
///     CROSS_MARKET         Cross-market                           -> trade
///     OVERSEAS             Overseas trade                         -> trade
///     *_PRICED / *_PRICE / *_DELAY_PRICE / DELAY / AVG_PRICE      -> derived or reference figure
///
/// The `INTER_*` variants are still SALES, so they are admitted. The official Python callback
/// example shows real `US.AAPL` ticks of type `ODD_LOT` carrying genuine volume, confirming the
/// non-AUTOMATCH trade variants are real prints rather than noise.
///
/// UNKNOWN IS NEVER A PRINT. Measured live, ~79% of SPY ticker pushes carried `ticker_type == 0`
/// (`UNKNOWN`), and the provider documents that value as literally "Unknown". Admitting it would
/// put unclassifiable events on the tape; rejecting it is the honest, fail-safe choice. The rate
/// is counted separately (`TickerAdmissionCounts.unknown`) so the mapping can be reviewed.
pub fn classify_ticker_type(value: i64) -> TickerKind {
    match value {
        // Sales: the provider says a trade happened at a price and size.
        ticker_type::AUTOMATCH
        | ticker_type::LATE
        | ticker_type::INTER_AUTOMATCH
        | ticker_type::ODD_LOT
        | ticker_type::BULK
        | ticker_type::CRASH
        | ticker_type::CROSS_MARKET
        | ticker_type::BULK_SOLD
        | ticker_type::FREE_ON_BOARD
        | ticker_type::RULE127_OR_155
        | ticker_type::SELLER
        | ticker_type::T
        | ticker_type::EXTENDED_TRADING_HOURS
        | ticker_type::CONTINGENT
        | ticker_type::OTC_SOLD
        | ticker_type::ODD_LOT_CROSS_MARKET
        | ticker_type::OVERSEAS => TickerKind::Execution,

        // Provider-declared NON-sales, plus auctions and derived/reference figures.
        ticker_type::NONE_AUTOMATCH
        | ticker_type::INTER_NONE_AUTOMATCH
        | ticker_type::AUCTION
        | ticker_type::AVG_PRICE
        | ticker_type::MARKET_CENTER_OPEN_PRICE
        | ticker_type::MARKET_CENTER_CLOSE_PRICE
        | ticker_type::MARKET_CENTER_OPENING
        | ticker_type::PRIOR_REFERENCE_PRICE
        | ticker_type::NEXT_DAY
        | ticker_type::DELAY
        | ticker_type::DERIVATIVELY_PRICED
        | ticker_type::REOPENING_PRICED
        | ticker_type::CLOSING_PRICED
        | ticker_type::COMPREHENSIVE_DELAY_PRICE => TickerKind::NonExecution,

        // `UNKNOWN` (0) and anything outside the documented enum: never a print.
        _ => TickerKind::Unknown,
    }
}

pub fn ticker_type_name(value: i64) -> Option<&'static str> {
    match value {
        ticker_type::AUTOMATCH => Some("Automatch"),
        ticker_type::LATE => Some("Late"),
        ticker_type::NONE_AUTOMATCH => Some("NoneAutomatch"),
        ticker_type::BULK => Some("Bulk"),
        ticker_type::AUCTION => Some("Auction"),
        ticker_type::EXTENDED_TRADING_HOURS => Some("ExtendedTradingHours"),
        ticker_type::AVG_PRICE => Some("AvgPrice"),
        ticker_type::CROSS_MARKET => Some("CrossMarket"),
        ticker_type::MARKET_CENTER_OPEN_PRICE => Some("MarketCenterOpenPrice"),
        ticker_type::MARKET_CENTER_CLOSE_PRICE => Some("MarketCenterClosePrice"),
        ticker_type::PRIOR_REFERENCE_PRICE => Some("PriorReferencePrice"),
        ticker_type::DELAY => Some("Delay"),
        ticker_type::NEXT_DAY => Some("NextDay"),
        ticker_type::OVERSEAS => Some("Overseas"),
        ticker_type::T => Some("T"),
        ticker_type::UNKNOWN => Some("Unknown"),
        ticker_type::INTER_AUTOMATCH => Some("InterAutomatch"),
        ticker_type::INTER_NONE_AUTOMATCH => Some("InterNoneAutomatch"),
        ticker_type::ODD_LOT => Some("OddLot"),
        ticker_type::CRASH => Some("Crash"),
        ticker_type::BULK_SOLD => Some("BulkSold"),
        ticker_type::FREE_ON_BOARD => Some("FreeOnBoard"),
        ticker_type::RULE127_OR_155 => Some("Rule127Or155"),
        ticker_type::MARKET_CENTER_OPENING => Some("MarketCenterOpening"),
        ticker_type::SELLER => Some("Seller"),
        ticker_type::CONTINGENT => Some("Contingent"),
        ticker_type::OTC_SOLD => Some("OtcSold"),
        ticker_type::ODD_LOT_CROSS_MARKET => Some("OddLotCrossMarket"),
        ticker_type::DERIVATIVELY_PRICED => Some("DerivativelyPriced"),
        ticker_type::REOPENING_PRICED => Some("ReOpeningPriced"),
        ticker_type::CLOSING_PRICED => Some("ClosingPriced"),
        ticker_type::COMPREHENSIVE_DELAY_PRICE => Some("ComprehensiveDelayPrice"),
        _ => None,
    }
}

pub struct Sha1 {
    state: [u32; 5],
    bits: u64,
    data: [u8; 64],
    data_len: usize,
}

impl Sha1 {
    pub fn new() -> Self {
        Sha1 {
            state: [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0],
            bits: 0,
            data: [0u8; 64],
            data_len: 0,
        }
    }

    pub fn update(&mut self, mut input: &[u8]) {
        self.bits += (input.len() as u64).wrapping_mul(8);
        while !input.is_empty() {
            let take = 64usize.saturating_sub(self.data_len).min(input.len());
            self.data[self.data_len..self.data_len + take].copy_from_slice(&input[..take]);
            self.data_len += take;
            input = &input[take..];
            if self.data_len == 64 {
                let block = self.data;
                self.block(block);
                self.data_len = 0;
            }
        }
    }

    pub fn digest(mut self) -> [u8; 20] {
        let bit_len = self.bits;
        let mut final_block = [0u8; 64];
        let pos = self.data_len;
        final_block[..pos].copy_from_slice(&self.data[..pos]);
        final_block[pos] = 0x80;
        // The padded message needs 1 byte for the 0x80 marker plus 8 bytes for the
        // 64-bit bit-length, so the length only fits in this block when
        // `pos + 1 + 8 <= 64`, i.e. `pos <= 55` (`pos >= 56` needs a second block).
        //
        // This condition was previously `pos > 56`, which skipped the extra block at
        // exactly `pos == 56`. There, `final_block[56] = 0x80` set above was then
        // OVERWRITTEN by the bit-length below, silently dropping the padding marker and
        // producing a wrong digest for every message whose length mod 64 is 56. That is a
        // live transport bug, not merely a test bug: it corrupts Moomoo frame digests
        // (`build_frame`) and HMAC-SHA1 auth for exactly those lengths.
        if pos >= 56 {
            self.block(final_block);
            final_block = [0u8; 64];
        }
        final_block[56..64].copy_from_slice(&bit_len.to_be_bytes());
        self.block(final_block);

        let mut out = [0u8; 20];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }

    fn block(&mut self, block: [u8; 64]) {
        const K: [u32; 4] = [0x5A827999, 0x6ED9EBA1, 0x8F1BBCDC, 0xCA62C1D6];
        let mut w = [0u32; 80];
        for i in 0..16 {
            let chunk = &block[i * 4..i * 4 + 4];
            w[i] = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = self.state;
        for (i, word) in w.iter().enumerate() {
            let (f, k) = if i < 20 {
                ((b & c) | ((!b) & d), K[0])
            } else if i < 40 {
                (b ^ c ^ d, K[1])
            } else if i < 60 {
                ((b & c) | (b & d) | (c & d), K[2])
            } else {
                (b ^ c ^ d, K[3])
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
    }
}

impl Default for Sha1 {
    fn default() -> Self {
        Sha1::new()
    }
}

pub fn sha1(data: &[u8]) -> [u8; 20] {
    let mut hasher = Sha1::new();
    hasher.update(data);
    hasher.digest()
}

pub fn build_frame(proto: u32, serial_no: u32, body: &[u8]) -> Vec<u8> {
    let digest = sha1(body);
    let mut out = Vec::with_capacity(HEAD_LEN + body.len());
    out.push(b'F');
    out.push(b'T');
    out.extend_from_slice(&proto.to_le_bytes());
    out.push(PROTO_FMT_PROTOBUF);
    out.push(PROTO_VER);
    out.extend_from_slice(&serial_no.to_le_bytes());
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&digest);
    out.extend_from_slice(&[0u8; 8]);
    out.extend_from_slice(body);
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameError {
    TooLarge,
    BadMagic,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Frame {
    pub proto_id: u32,
    pub serial_no: u32,
    pub body: Vec<u8>,
}

pub fn parse_frame(buf: &[u8]) -> Result<Option<(Frame, usize)>, FrameError> {
    if buf.len() >= 2 && (buf[0] != b'F' || buf[1] != b'T') {
        return Err(FrameError::BadMagic);
    }
    if buf.len() < HEAD_LEN {
        return Ok(None);
    }
    let proto_id = u32::from_le_bytes([buf[2], buf[3], buf[4], buf[5]]);
    let serial_no = u32::from_le_bytes(buf[8..12].try_into().unwrap());
    let body_len = u32::from_le_bytes(buf[12..16].try_into().unwrap()) as usize;
    if buf.len() < HEAD_LEN + body_len {
        return Ok(None);
    }
    if body_len > MAX_FRAME_BODY {
        return Err(FrameError::TooLarge);
    }
    let body = buf[HEAD_LEN..HEAD_LEN + body_len].to_vec();
    Ok(Some((Frame { proto_id, serial_no, body }, HEAD_LEN + body_len)))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireError;

impl fmt::Display for WireError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "malformed protobuf payload")
    }
}

impl std::error::Error for WireError {}

pub struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        Reader { data, pos: 0 }
    }

    pub fn is_empty(&self) -> bool {
        self.pos >= self.data.len()
    }

    pub fn varint(&mut self) -> Result<u64, WireError> {
        let mut result: u64 = 0;
        let mut shift = 0u32;
        loop {
            let byte = *self.data.get(self.pos).ok_or(WireError)?;
            self.pos += 1;
            result |= ((byte & 0x7F) as u64) << shift;
            if byte & 0x80 == 0 {
                return Ok(result);
            }
            shift += 7;
            if shift >= 64 {
                return Err(WireError);
            }
        }
    }

    pub fn fixed64(&mut self) -> Result<f64, WireError> {
        if self.pos + 8 > self.data.len() {
            return Err(WireError);
        }
        let bytes: [u8; 8] = self.data[self.pos..self.pos + 8].try_into().unwrap();
        self.pos += 8;
        Ok(f64::from_le_bytes(bytes))
    }

    pub fn length_delimited(&mut self) -> Result<&'a [u8], WireError> {
        let len = self.varint()? as usize;
        if self.pos + len > self.data.len() {
            return Err(WireError);
        }
        let out = &self.data[self.pos..self.pos + len];
        self.pos += len;
        Ok(out)
    }

    pub fn tag(&mut self) -> Result<(u32, u8), WireError> {
        if self.is_empty() {
            return Err(WireError);
        }
        let key = self.varint()?;
        let field = (key >> 3) as u32;
        let wire = (key & 0x07) as u8;
        if field == 0 {
            return Err(WireError);
        }
        Ok((field, wire))
    }

    pub fn skip(&mut self, wire: u8) -> Result<(), WireError> {
        match wire {
            0 => {
                self.varint()?;
            }
            1 => {
                if self.pos + 8 > self.data.len() {
                    return Err(WireError);
                }
                self.pos += 8;
            }
            2 => {
                self.length_delimited()?;
            }
            5 => {
                if self.pos + 4 > self.data.len() {
                    return Err(WireError);
                }
                self.pos += 4;
            }
            _ => return Err(WireError),
        }
        Ok(())
    }
}

fn write_varint(out: &mut Vec<u8>, mut value: u64) {
    loop {
        let byte = (value & 0x7F) as u8;
        value >>= 7;
        if value == 0 {
            out.push(byte);
            break;
        }
        out.push(byte | 0x80);
    }
}

fn field_varint(out: &mut Vec<u8>, field: u32, value: u64) {
    write_varint(out, ((field as u64) << 3) | 0);
    write_varint(out, value);
}

fn field_string(out: &mut Vec<u8>, field: u32, value: &str) {
    write_varint(out, ((field as u64) << 3) | 2);
    write_varint(out, value.len() as u64);
    out.extend_from_slice(value.as_bytes());
}

fn field_bytes(out: &mut Vec<u8>, field: u32, value: &[u8]) {
    write_varint(out, ((field as u64) << 3) | 2);
    write_varint(out, value.len() as u64);
    out.extend_from_slice(value);
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Security {
    pub market: i64,
    pub code: String,
}

pub fn encode_security(market: i64, code: &str) -> Vec<u8> {
    let mut out = Vec::new();
    field_varint(&mut out, 1, market as u64);
    field_string(&mut out, 2, code);
    out
}

fn parse_security(rd: &mut Reader<'_>) -> Result<Security, WireError> {
    let mut security = Security { market: 0, code: String::new() };
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => security.market = rd.varint()? as i64,
            2 => {
                let bytes = rd.length_delimited()?;
                security.code = String::from_utf8_lossy(bytes).into_owned();
            }
            _ => rd.skip(wire)?,
        }
    }
    Ok(security)
}

#[derive(Debug, Clone, PartialEq)]
pub struct BasicQot {
    pub security: Security,
    pub is_suspended: bool,
    pub high_price: f64,
    pub open_price: f64,
    pub low_price: f64,
    pub cur_price: f64,
    pub last_close_price: f64,
    pub volume: i64,
    pub turnover: f64,
    pub update_time: String,
    pub update_timestamp: f64,
    pub pre_market_price: Option<f64>,
    pub after_market_price: Option<f64>,
}

fn parse_basic_qot(rd: &mut Reader<'_>) -> Result<BasicQot, WireError> {
    let mut q = BasicQot {
        security: Security { market: 0, code: String::new() },
        is_suspended: false,
        high_price: 0.0,
        open_price: 0.0,
        low_price: 0.0,
        cur_price: 0.0,
        last_close_price: 0.0,
        volume: 0,
        turnover: 0.0,
        update_time: String::new(),
        update_timestamp: 0.0,
        pre_market_price: None,
        after_market_price: None,
    };
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => {
                let bytes = rd.length_delimited()?;
                q.security = parse_security(&mut Reader::new(bytes))?;
            }
            2 => q.is_suspended = rd.varint()? != 0,
            6 => q.high_price = rd.fixed64()?,
            7 => q.open_price = rd.fixed64()?,
            8 => q.low_price = rd.fixed64()?,
            9 => q.cur_price = rd.fixed64()?,
            10 => q.last_close_price = rd.fixed64()?,
            11 => q.volume = rd.varint()? as i64,
            12 => q.turnover = rd.fixed64()?,
            5 => {
                let bytes = rd.length_delimited()?;
                q.update_time = String::from_utf8_lossy(bytes).into_owned();
            }
            18 => q.update_timestamp = rd.fixed64()?,
            // 19/20 are NESTED messages (`Qot_UpdateBasicQot.BasicQot.preMarketPrice`
            // / `.afterMarketPrice`), so the length prefix must be consumed and the
            // sub-message read from its OWN reader.
            //
            // Passing the parent reader here was a live data-loss bug, not a style issue:
            // `parse_pre_after_price` loops `while !rd.is_empty()`, so it ran on to the end
            // of the enclosing BasicQot, read field 20's own tag, skipped the after-hours
            // price as unknown padding, and returned `None` because it never saw field 1 of
            // its own sub-message. Where the trailing bytes were not a clean tag the read
            // desynchronised and returned `WireError` instead, which propagated all the way
            // out of `parse_basic_qot_list_s2c` and made the caller discard the WHOLE frame
            // -- so one symbol's pre-market price took every other symbol's quote with it.
            // These fields are only populated during PRE and ATH, so this is precisely the
            // path the extended-hours price surface depends on.
            19 => {
                let bytes = rd.length_delimited()?;
                q.pre_market_price = parse_pre_after_price(&mut Reader::new(bytes))?;
            }
            20 => {
                let bytes = rd.length_delimited()?;
                q.after_market_price = parse_pre_after_price(&mut Reader::new(bytes))?;
            }
            _ => rd.skip(wire)?,
        }
    }
    Ok(q)
}

fn parse_pre_after_price(rd: &mut Reader<'_>) -> Result<Option<f64>, WireError> {
    let mut price: Option<f64> = None;
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => price = Some(rd.fixed64()?),
            _ => rd.skip(wire)?,
        }
    }
    Ok(price)
}

#[derive(Debug, Clone, PartialEq)]
pub struct KLine {
    pub time: String,
    pub is_blank: bool,
    pub high_price: f64,
    pub open_price: f64,
    pub low_price: f64,
    pub close_price: f64,
    pub volume: i64,
    pub turnover: f64,
    pub timestamp: f64,
}

fn parse_k_line(rd: &mut Reader<'_>) -> Result<KLine, WireError> {
    let mut kl = KLine {
        time: String::new(),
        is_blank: false,
        high_price: 0.0,
        open_price: 0.0,
        low_price: 0.0,
        close_price: 0.0,
        volume: 0,
        turnover: 0.0,
        timestamp: 0.0,
    };
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => {
                let bytes = rd.length_delimited()?;
                kl.time = String::from_utf8_lossy(bytes).into_owned();
            }
            2 => kl.is_blank = rd.varint()? != 0,
            3 => kl.high_price = rd.fixed64()?,
            4 => kl.open_price = rd.fixed64()?,
            5 => kl.low_price = rd.fixed64()?,
            6 => kl.close_price = rd.fixed64()?,
            8 => kl.volume = rd.varint()? as i64,
            9 => kl.turnover = rd.fixed64()?,
            13 => kl.timestamp = rd.fixed64()?,
            _ => rd.skip(wire)?,
        }
    }
    Ok(kl)
}

#[derive(Debug, Clone, PartialEq)]
pub struct OrderBook {
    pub price: f64,
    pub volume: i64,
    pub order_count: i32,
}

fn parse_order_book(rd: &mut Reader<'_>) -> Result<OrderBook, WireError> {
    let mut book = OrderBook { price: 0.0, volume: 0, order_count: 0 };
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => book.price = rd.fixed64()?,
            2 => book.volume = rd.varint()? as i64,
            3 => book.order_count = rd.varint()? as i32,
            _ => rd.skip(wire)?,
        }
    }
    Ok(book)
}

#[derive(Debug, Clone, PartialEq)]
pub struct Ticker {
    pub time: String,
    pub sequence: i64,
    pub dir: i64,
    pub price: f64,
    pub volume: i64,
    pub ticker_type: i64,
    pub timestamp: f64,
}

fn parse_ticker(rd: &mut Reader<'_>) -> Result<Ticker, WireError> {
    let mut ticker = Ticker {
        time: String::new(),
        sequence: 0,
        dir: 0,
        price: 0.0,
        volume: 0,
        ticker_type: 0,
        timestamp: 0.0,
    };
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => {
                let bytes = rd.length_delimited()?;
                ticker.time = String::from_utf8_lossy(bytes).into_owned();
            }
            2 => ticker.sequence = rd.varint()? as i64,
            3 => ticker.dir = rd.varint()? as i64,
            4 => ticker.price = rd.fixed64()?,
            5 => ticker.volume = rd.varint()? as i64,
            8 => ticker.ticker_type = rd.varint()? as i64,
            11 => ticker.timestamp = rd.fixed64()?,
            _ => rd.skip(wire)?,
        }
    }
    Ok(ticker)
}

#[derive(Debug, Clone, PartialEq)]
pub struct SnapshotBasic {
    pub security: Security,
    pub cur_price: f64,
    pub bid_price: f64,
    pub ask_price: f64,
    pub bid_vol: i64,
    pub ask_vol: i64,
    pub high_price: f64,
    pub open_price: f64,
    pub low_price: f64,
    pub last_close_price: f64,
    pub volume: i64,
    pub turnover: f64,
    pub update_timestamp: f64,
}

fn parse_snapshot_basic(rd: &mut Reader<'_>) -> Result<SnapshotBasic, WireError> {
    let mut s = SnapshotBasic {
        security: Security { market: 0, code: String::new() },
        cur_price: 0.0,
        bid_price: 0.0,
        ask_price: 0.0,
        bid_vol: 0,
        ask_vol: 0,
        high_price: 0.0,
        open_price: 0.0,
        low_price: 0.0,
        last_close_price: 0.0,
        volume: 0,
        turnover: 0.0,
        update_timestamp: 0.0,
    };
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => {
                let bytes = rd.length_delimited()?;
                s.security = parse_security(&mut Reader::new(bytes))?;
            }
            8 => s.high_price = rd.fixed64()?,
            9 => s.open_price = rd.fixed64()?,
            10 => s.low_price = rd.fixed64()?,
            11 => s.last_close_price = rd.fixed64()?,
            12 => s.cur_price = rd.fixed64()?,
            13 => s.volume = rd.varint()? as i64,
            14 => s.turnover = rd.fixed64()?,
            17 => s.update_timestamp = rd.fixed64()?,
            18 => s.ask_price = rd.fixed64()?,
            19 => s.bid_price = rd.fixed64()?,
            20 => s.ask_vol = rd.varint()? as i64,
            21 => s.bid_vol = rd.varint()? as i64,
            _ => rd.skip(wire)?,
        }
    }
    Ok(s)
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct RspEnvelope {
    pub ret_type: i64,
    pub ret_msg: String,
    pub err_code: i64,
    pub s2c: Option<Vec<u8>>,
}

pub fn parse_response_envelope(body: &[u8]) -> Result<RspEnvelope, WireError> {
    let mut env = RspEnvelope { ret_type: -400, ..Default::default() };
    let mut rd = Reader::new(body);
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => env.ret_type = rd.varint()? as i64,
            2 => {
                let bytes = rd.length_delimited()?;
                env.ret_msg = String::from_utf8_lossy(bytes).into_owned();
            }
            3 => env.err_code = rd.varint()? as i64,
            4 => {
                let s2c = rd.length_delimited()?;
                env.s2c = Some(s2c.to_vec());
            }
            _ => rd.skip(wire)?,
        }
    }
    Ok(env)
}

#[derive(Debug, Clone, PartialEq)]
pub struct InitConnectS2C {
    pub server_ver: i64,
    pub login_user_id: u64,
    pub conn_id: u64,
    pub conn_key: String,
    pub keep_alive_interval: i64,
    pub user_attribution: i64,
}

pub fn parse_init_connect_s2c(s2c: &[u8]) -> Result<InitConnectS2C, WireError> {
    let mut r = InitConnectS2C {
        server_ver: 0,
        login_user_id: 0,
        conn_id: 0,
        conn_key: String::new(),
        keep_alive_interval: 0,
        user_attribution: 0,
    };
    let mut rd = Reader::new(s2c);
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => r.server_ver = rd.varint()? as i64,
            2 => r.login_user_id = rd.varint()?,
            3 => r.conn_id = rd.varint()?,
            4 => {
                let bytes = rd.length_delimited()?;
                r.conn_key = String::from_utf8_lossy(bytes).into_owned();
            }
            5 => r.keep_alive_interval = rd.varint()? as i64,
            7 => r.user_attribution = rd.varint()? as i64,
            _ => rd.skip(wire)?,
        }
    }
    Ok(r)
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct GlobalStateS2C {
    pub market_hk: i64,
    pub market_us: i64,
    pub qot_logined: bool,
    pub trd_logined: bool,
    pub server_ver: i64,
    pub time_ms: i64,
    pub qot_svr_ip_addr: Option<String>,
}

pub fn parse_global_state_s2c(s2c: &[u8]) -> Result<GlobalStateS2C, WireError> {
    let mut r = GlobalStateS2C::default();
    let mut rd = Reader::new(s2c);
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => r.market_hk = rd.varint()? as i64,
            2 => r.market_us = rd.varint()? as i64,
            6 => r.qot_logined = rd.varint()? != 0,
            7 => r.trd_logined = rd.varint()? != 0,
            8 => r.server_ver = rd.varint()? as i64,
            10 => r.time_ms = (rd.varint()? as i64) * 1000,
            13 => {
                let bytes = rd.length_delimited()?;
                r.qot_svr_ip_addr = Some(String::from_utf8_lossy(bytes).into_owned());
            }
            _ => rd.skip(wire)?,
        }
    }
    Ok(r)
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct SubInfoS2C {
    pub total_used_quota: i64,
    pub remain_quota: i64,
    pub own_sub_types: Vec<i64>,
}

pub fn parse_sub_info_s2c(s2c: &[u8]) -> Result<SubInfoS2C, WireError> {
    let mut r = SubInfoS2C::default();
    let mut rd = Reader::new(s2c);
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => {
                let conn = rd.length_delimited()?;
                let mut conn_rd = Reader::new(conn);
                while !conn_rd.is_empty() {
                    let (efield, ewire) = conn_rd.tag()?;
                    match efield {
                        1 => {
                            let sub = conn_rd.length_delimited()?;
                            let mut sub_rd = Reader::new(sub);
                            let mut sub_type = 0i64;
                            while !sub_rd.is_empty() {
                                let (sub_field, sub_wire) = sub_rd.tag()?;
                                match sub_field {
                                    1 => sub_type = sub_rd.varint()? as i64,
                                    _ => sub_rd.skip(sub_wire)?,
                                }
                            }
                            if sub_type != 0 && !r.own_sub_types.contains(&sub_type) {
                                r.own_sub_types.push(sub_type);
                            }
                        }
                        2 => {
                            conn_rd.varint()?;
                        }
                        3 => {
                            conn_rd.varint()?;
                        }
                        _ => conn_rd.skip(ewire)?,
                    }
                }
            }
            2 => r.total_used_quota = rd.varint()? as i64,
            3 => r.remain_quota = rd.varint()? as i64,
            _ => rd.skip(wire)?,
        }
    }
    Ok(r)
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct OrderBookS2C {
    pub security: Security,
    pub bids: Vec<OrderBook>,
    pub asks: Vec<OrderBook>,
    pub svr_recv_time_timestamp: f64,
}

pub fn parse_order_book_s2c(s2c: &[u8]) -> Result<OrderBookS2C, WireError> {
    let mut r = OrderBookS2C { security: Security { market: 0, code: String::new() }, ..Default::default() };
    let mut rd = Reader::new(s2c);
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => {
                let bytes = rd.length_delimited()?;
                r.security = parse_security(&mut Reader::new(bytes))?;
            }
            2 => {
                let bytes = rd.length_delimited()?;
                r.asks.push(parse_order_book(&mut Reader::new(bytes))?);
            }
            3 => {
                let bytes = rd.length_delimited()?;
                r.bids.push(parse_order_book(&mut Reader::new(bytes))?);
            }
            5 => r.svr_recv_time_timestamp = rd.fixed64()?,
            7 => {
                rd.fixed64()?;
            }
            _ => rd.skip(wire)?,
        }
    }
    Ok(r)
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct TickerS2C {
    pub security: Security,
    pub tickers: Vec<Ticker>,
}

pub fn parse_ticker_s2c(s2c: &[u8]) -> Result<TickerS2C, WireError> {
    let mut r = TickerS2C { security: Security { market: 0, code: String::new() }, ..Default::default() };
    let mut rd = Reader::new(s2c);
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => {
                let bytes = rd.length_delimited()?;
                r.security = parse_security(&mut Reader::new(bytes))?;
            }
            2 => {
                let bytes = rd.length_delimited()?;
                r.tickers.push(parse_ticker(&mut Reader::new(bytes))?);
            }
            _ => rd.skip(wire)?,
        }
    }
    Ok(r)
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct KlS2C {
    pub security: Security,
    pub kl_type: i64,
    pub kls: Vec<KLine>,
    /// Pagination cursor returned by RequestHistoryKL (field 3 nextKLTime).
    pub next_kl_time: Option<String>,
    /// Whether to return US pre-market and after-hours historical candles.
    /// Supported for <=60-minute bars (default false = RTH only).
    pub extended_time: bool,
    /// US non-regular-session historical K-lines session selector.
    /// Maps to qot_market_state enum values for extended-hours sessions.
    pub session: i32,
}

pub fn parse_kl_s2c(s2c: &[u8]) -> Result<KlS2C, WireError> {
    let mut r = KlS2C { security: Security { market: 0, code: String::new() }, ..Default::default() };
    let mut rd = Reader::new(s2c);
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => {
                let bytes = rd.length_delimited()?;
                r.security = parse_security(&mut Reader::new(bytes))?;
            }
            2 => {
                let bytes = rd.length_delimited()?;
                r.kls.push(parse_k_line(&mut Reader::new(bytes))?);
            }
            3 => {
                let bytes = rd.length_delimited()?;
                r.next_kl_time = Some(String::from_utf8_lossy(bytes).into_owned());
            }
            9 => {
                r.extended_time = rd.varint()? != 0;
            }
            10 => {
                r.session = rd.varint()? as i32;
            }
            _ => rd.skip(wire)?,
        }
    }
    Ok(r)
}

pub fn parse_kl_update_s2c(s2c: &[u8]) -> Result<KlS2C, WireError> {
    let mut r = KlS2C { security: Security { market: 0, code: String::new() }, ..Default::default() };
    let mut rd = Reader::new(s2c);
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            2 => r.kl_type = rd.varint()? as i64,
            3 => {
                let bytes = rd.length_delimited()?;
                r.security = parse_security(&mut Reader::new(bytes))?;
            }
            4 => {
                let bytes = rd.length_delimited()?;
                r.kls.push(parse_k_line(&mut Reader::new(bytes))?);
            }
            _ => rd.skip(wire)?,
        }
    }
    Ok(r)
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct BasicQotListS2C {
    pub qots: Vec<BasicQot>,
}

pub fn parse_basic_qot_list_s2c(s2c: &[u8]) -> Result<BasicQotListS2C, WireError> {
    let mut r = BasicQotListS2C::default();
    let mut rd = Reader::new(s2c);
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => {
                let bytes = rd.length_delimited()?;
                r.qots.push(parse_basic_qot(&mut Reader::new(bytes))?);
            }
            _ => rd.skip(wire)?,
        }
    }
    Ok(r)
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct SnapshotListS2C {
    pub snapshots: Vec<SnapshotBasic>,
}

pub fn parse_snapshot_list_s2c(s2c: &[u8]) -> Result<SnapshotListS2C, WireError> {
    let mut r = SnapshotListS2C::default();
    let mut rd = Reader::new(s2c);
    while !rd.is_empty() {
        let (field, wire) = rd.tag()?;
        match field {
            1 => {
                let snap = rd.length_delimited()?;
                let mut snap_rd = Reader::new(snap);
                while !snap_rd.is_empty() {
                    let (efield, ewire) = snap_rd.tag()?;
                    match efield {
                        1 => {
                            let bytes = snap_rd.length_delimited()?;
                            r.snapshots.push(parse_snapshot_basic(&mut Reader::new(bytes))?);
                        }
                        _ => snap_rd.skip(ewire)?,
                    }
                }
            }
            _ => rd.skip(wire)?,
        }
    }
    Ok(r)
}

pub fn encode_init_connect(client_id: &str, client_ver: i64, recv_notify: bool, push_proto_fmt: i64) -> Vec<u8> {
    let mut c2s = Vec::new();
    field_varint(&mut c2s, 1, client_ver as u64);
    field_string(&mut c2s, 2, client_id);
    field_varint(&mut c2s, 3, if recv_notify { 1 } else { 0 });
    field_varint(&mut c2s, 4, u64::MAX);
    field_varint(&mut c2s, 5, push_proto_fmt as u64);
    field_string(&mut c2s, 6, "Rust");
    let mut out = Vec::new();
    field_bytes(&mut out, 1, &c2s);
    out
}

pub fn encode_keep_alive(timestamp_ms: i64) -> Vec<u8> {
    let mut c2s = Vec::new();
    field_varint(&mut c2s, 1, (timestamp_ms / 1000) as u64);
    let mut out = Vec::new();
    field_bytes(&mut out, 1, &c2s);
    out
}

pub fn encode_get_global_state(user_id: u64) -> Vec<u8> {
    let mut c2s = Vec::new();
    field_varint(&mut c2s, 1, user_id);
    let mut out = Vec::new();
    field_bytes(&mut out, 1, &c2s);
    out
}

pub fn encode_get_sub_info() -> Vec<u8> {
    let mut out = Vec::new();
    field_bytes(&mut out, 1, &[]);
    out
}

pub fn encode_qot_sub(securities: &[Security], sub_types: &[i64], is_sub: bool, reg_push: bool, first_push: bool) -> Vec<u8> {
    let mut c2s = Vec::new();
    for sec in securities {
        field_bytes(&mut c2s, 1, &encode_security(sec.market, &sec.code));
    }
    for st in sub_types {
        field_varint(&mut c2s, 2, *st as u64);
    }
    field_varint(&mut c2s, 3, if is_sub { 1 } else { 0 });
    field_varint(&mut c2s, 4, if reg_push { 1 } else { 0 });
    field_varint(&mut c2s, 6, if first_push { 1 } else { 0 });
    let mut out = Vec::new();
    field_bytes(&mut out, 1, &c2s);
    out
}

pub fn encode_get_kl(sec: &Security, kl_type: i64, req_num: i64) -> Vec<u8> {
    let mut c2s = Vec::new();
    field_varint(&mut c2s, 1, rehab_type::NONE as u64);
    field_varint(&mut c2s, 2, kl_type as u64);
    field_bytes(&mut c2s, 3, &encode_security(sec.market, &sec.code));
    field_varint(&mut c2s, 4, req_num as u64);
    let mut out = Vec::new();
    field_bytes(&mut out, 1, &c2s);
    out
}

pub fn encode_request_history_kl(sec: &Security, kl_type: i64, begin_time: &str, end_time: &str, max_ack_kl_num: i64, extended_time: bool, session: i32) -> Vec<u8> {
    let mut c2s = Vec::new();
    field_varint(&mut c2s, 1, rehab_type::NONE as u64);
    field_varint(&mut c2s, 2, kl_type as u64);
    field_bytes(&mut c2s, 3, &encode_security(sec.market, &sec.code));
    field_string(&mut c2s, 4, begin_time);
    field_string(&mut c2s, 5, end_time);
    field_varint(&mut c2s, 6, max_ack_kl_num as u64);
    // Field 9: whether to return US pre-market and after-hours historical candles.
    field_varint(&mut c2s, 9, extended_time as u64);
    // Field 10: US non-regular-session historical K-lines session selector.
    field_varint(&mut c2s, 10, session as u64);
    let mut out = Vec::new();
    field_bytes(&mut out, 1, &c2s);
    out
}

pub fn encode_get_security_snapshot(securities: &[Security]) -> Vec<u8> {
    let mut c2s = Vec::new();
    for sec in securities {
        field_bytes(&mut c2s, 1, &encode_security(sec.market, &sec.code));
    }
    let mut out = Vec::new();
    field_bytes(&mut out, 1, &c2s);
    out
}

pub fn normalize_security(symbol: &str) -> Result<(i64, String), String> {
    let trimmed = symbol.trim();
    if trimmed.is_empty() {
        return Err("Moomoo symbol must not be empty.".to_string());
    }
    let upper = trimmed.to_uppercase();
    if let Some(code) = upper.strip_prefix("US.") {
        if code.is_empty() {
            return Err(format!("Invalid Moomoo symbol: {symbol}"));
        }
        return Ok((market::US, code.to_string()));
    }
    if upper.contains('.') {
        return Err(format!(
            "Only U.S. market securities are supported by the Moomoo backend at this milestone: {symbol}"
        ));
    }
    Ok((market::US, upper))
}

pub fn security_symbol(sec: &Security) -> String {
    if sec.market == market::US {
        sec.code.clone()
    } else {
        format!("{}.{}", sec.market, sec.code)
    }
}

pub fn session_phase_from_us_state(market_us: i64) -> &'static str {
    match market_us {
        qot_market_state::PRE_MARKET_BEGIN | qot_market_state::PRE_MARKET_END => "PRE_MARKET",
        qot_market_state::AFTER_HOURS_BEGIN | qot_market_state::AFTER_HOURS_END | qot_market_state::OVERNIGHT => "AFTER_HOURS",
        qot_market_state::CLOSED => "CLOSED",
        _ if market_us > 0 => "REGULAR",
        _ => "CLOSED",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Wire-type 1 (64-bit) field writer, the encoding Moomoo uses for every price.
    fn field_double(out: &mut Vec<u8>, field: u32, value: f64) {
        write_varint(out, ((field as u64) << 3) | 1);
        out.extend_from_slice(&value.to_le_bytes());
    }

    /// A BasicQot carrying extended-hours prices, shaped exactly as the real gateway
    /// serialises it: ascending field order, so 18, then 19, then 20, each nested price
    /// carried in its own length-delimited sub-message.
    fn basic_qot_with_extended_hours() -> Vec<u8> {
        let mut pre = Vec::new();
        field_double(&mut pre, 1, 101.25);
        let mut after = Vec::new();
        field_double(&mut after, 1, 103.50);

        let mut qot = Vec::new();
        field_bytes(&mut qot, 1, &encode_security(11, "US.AAPL"));
        field_varint(&mut qot, 2, 0);
        field_string(&mut qot, 5, "2026-09-30 16:00:00");
        field_double(&mut qot, 9, 102.75);
        field_double(&mut qot, 18, 1_789_000_000.0);
        field_bytes(&mut qot, 19, &pre);
        field_bytes(&mut qot, 20, &after);

        let mut list = Vec::new();
        field_bytes(&mut list, 1, &qot);
        list
    }

    /// Fields 19/20 (preMarketPrice / afterMarketPrice) are NESTED length-delimited
    /// sub-messages. Reading them straight off the parent reader makes the nested parser
    /// consume the rest of the enclosing BasicQot: it reads field 20's own tag, skips it
    /// as unknown padding, and never reaches field 1 of its own sub-message - so
    /// preMarketPrice always comes back `None` and afterMarketPrice is always lost.
    ///
    /// This is 100% deterministic for any frame that carries extended-hours prices, which
    /// is precisely the PRE (04:00-09:30 ET) and ATH (16:00-20:00 ET) windows that the
    /// price surface is supposed to report on.
    #[test]
    fn pre_and_after_market_prices_survive_the_sub_message_boundary() {
        let list = parse_basic_qot_list_s2c(&basic_qot_with_extended_hours())
            .expect("a well-formed BasicQotList must decode");
        let qot = &list.qots[0];

        assert_eq!(qot.security.code, "US.AAPL");
        assert_eq!(qot.cur_price, 102.75);
        assert_eq!(
            qot.pre_market_price,
            Some(101.25),
            "preMarketPrice is present on the wire but was dropped by the parser"
        );
        assert_eq!(
            qot.after_market_price,
            Some(103.50),
            "afterMarketPrice was consumed as unknown padding inside the field-19 sub-message"
        );
    }

    /// The sibling fields AFTER the nested prices must still decode. Without the length
    /// prefix the parent reader is left misaligned, so a trailing field is not merely
    /// lost - it can abort the decode and take every other symbol in the frame with it.
    #[test]
    fn a_field_after_the_nested_prices_is_not_swallowed() {
        let mut pre = Vec::new();
        field_double(&mut pre, 1, 101.25);

        let mut qot = Vec::new();
        field_bytes(&mut qot, 1, &encode_security(11, "US.AAPL"));
        field_bytes(&mut qot, 19, &pre);
        // A trailing `curPrice` that a correct parser must still reach.
        field_double(&mut qot, 9, 102.75);

        let mut list = Vec::new();
        field_bytes(&mut list, 1, &qot);

        let decoded = parse_basic_qot_list_s2c(&list)
            .expect("a BasicQotList with a trailing field must decode");
        assert_eq!(decoded.qots[0].cur_price, 102.75);
    }

    #[test]
    fn sha1_known_vectors() {
        assert_eq!(
            sha1(b"abc"),
            [
                0xa9, 0x99, 0x3e, 0x36, 0x47, 0x06, 0x81, 0x6a, 0xba, 0x3e, 0x25, 0x71, 0x78, 0x50,
                0xc2, 0x6c, 0x9c, 0xd0, 0xd8, 0x9d
            ]
        );
        assert_eq!(
            sha1(b""),
            [0xda, 0x39, 0xa3, 0xee, 0x5e, 0x6b, 0x4b, 0x0d, 0x32, 0x55, 0xbf, 0xef, 0x95, 0x60, 0x18, 0x90, 0xaf, 0xd8, 0x07, 0x09]
        );
        assert_eq!(
            sha1(b"don't you, forget about me"),
            [0xd7, 0x87, 0x0e, 0xca, 0x22, 0xfe, 0xc0, 0x86, 0x35, 0xdb, 0xd2, 0x8c, 0x41, 0x18, 0xa7, 0xa1, 0xbb, 0x74, 0xcf, 0xf2]
        );

        // Boundary lengths: must match independent SHA1 references.
        let a57 = vec![b'a'; 57];
        let b60 = vec![b'b'; 60];
        let c64 = vec![b'c'; 64];
        let d65 = vec![b'd'; 65];
        assert_eq!(
            sha1(&a57),
            [0xf0, 0x8f, 0x24, 0x90, 0x8d, 0x68, 0x25, 0x55, 0x11, 0x1b, 0xe7, 0xff, 0x6f, 0x00, 0x4e, 0x78, 0x28, 0x3d, 0x98, 0x9a]
        );
        assert_eq!(
            sha1(&b60),
            [0x08, 0x82, 0xf4, 0x75, 0x55, 0x91, 0x48, 0x50, 0x70, 0x2b, 0xa2, 0xac, 0x8f, 0x0d, 0x02, 0xc0, 0x1a, 0x3b, 0xe9, 0xbc]
        );
        assert_eq!(
            sha1(&c64),
            [0xb2, 0x9f, 0xcb, 0x5f, 0x41, 0x61, 0x4b, 0x4e, 0xc8, 0x1c, 0x87, 0xe4, 0x61, 0x4f, 0xfe, 0x8b, 0x9a, 0xce, 0x1d, 0x4e]
        );
        assert_eq!(
            sha1(&d65),
            [0x9b, 0x81, 0x5b, 0xfb, 0xeb, 0x05, 0x28, 0x0b, 0x69, 0x6f, 0x4a, 0xee, 0x68, 0x06, 0x6c, 0x6f, 0x98, 0xf5, 0x96, 0x46]
        );
    }

    /// Exhaustive SHA-1 padding proof: every message length in `0..72` of a single
    /// character, so all 64 block residues plus the two extra-block cases.
    ///
    /// 55/56 is where padding first spills into a second block, and 56 is exactly the
    /// length the implementation got wrong (`pos > 56` instead of `pos >= 56`, which
    /// let the bit-length overwrite the 0x80 marker). Four spot lengths could pass while
    /// another residue was still broken, so every residue is pinned here.
    ///
    /// Ground truth is Python `hashlib.sha1`, independent of this crate.
    #[test]
    fn sha1_matches_reference_for_every_padding_residue() {
        const VECTORS: &[(usize, [u8; 20])] = &[
    (0, [0xda, 0x39, 0xa3, 0xee, 0x5e, 0x6b, 0x4b, 0x0d, 0x32, 0x55, 0xbf, 0xef, 0x95, 0x60, 0x18, 0x90, 0xaf, 0xd8, 0x07, 0x09]),
    (1, [0x86, 0xf7, 0xe4, 0x37, 0xfa, 0xa5, 0xa7, 0xfc, 0xe1, 0x5d, 0x1d, 0xdc, 0xb9, 0xea, 0xea, 0xea, 0x37, 0x76, 0x67, 0xb8]),
    (2, [0xe0, 0xc9, 0x03, 0x58, 0x98, 0xdd, 0x52, 0xfc, 0x65, 0xc4, 0x14, 0x54, 0xce, 0xc9, 0xc4, 0xd2, 0x61, 0x1b, 0xfb, 0x37]),
    (3, [0x7e, 0x24, 0x0d, 0xe7, 0x4f, 0xb1, 0xed, 0x08, 0xfa, 0x08, 0xd3, 0x80, 0x63, 0xf6, 0xa6, 0xa9, 0x14, 0x62, 0xa8, 0x15]),
    (4, [0x70, 0xc8, 0x81, 0xd4, 0xa2, 0x69, 0x84, 0xdd, 0xce, 0x79, 0x5f, 0x6f, 0x71, 0x81, 0x7c, 0x9c, 0xf4, 0x48, 0x0e, 0x79]),
    (5, [0xdf, 0x51, 0xe3, 0x7c, 0x26, 0x9a, 0xa9, 0x4d, 0x38, 0xf9, 0x3e, 0x53, 0x7b, 0xf6, 0xe2, 0x02, 0x0b, 0x21, 0x40, 0x6c]),
    (6, [0xf7, 0xa9, 0xe2, 0x47, 0x77, 0xec, 0x23, 0x21, 0x2c, 0x54, 0xd7, 0xa3, 0x50, 0xbc, 0x5b, 0xea, 0x54, 0x77, 0xfd, 0xbb]),
    (7, [0xe9, 0x3b, 0x4e, 0x3c, 0x46, 0x4f, 0xfd, 0x51, 0x73, 0x2f, 0xbd, 0x6d, 0xed, 0x71, 0x7e, 0x9e, 0xfd, 0xa2, 0x8a, 0xad]),
    (8, [0xb4, 0x80, 0xc0, 0x74, 0xd6, 0xb7, 0x59, 0x47, 0xc0, 0x26, 0x81, 0xf3, 0x1c, 0x90, 0xc6, 0x68, 0xc4, 0x6b, 0xf6, 0xb8]),
    (9, [0x28, 0x82, 0xf3, 0x8e, 0x57, 0x51, 0x01, 0xba, 0x61, 0x5f, 0x72, 0x5a, 0xf5, 0xe5, 0x9b, 0xf2, 0x33, 0x3a, 0x9a, 0x68]),
    (10, [0x34, 0x95, 0xff, 0x69, 0xd3, 0x46, 0x71, 0xd1, 0xe1, 0x5b, 0x33, 0xa6, 0x3c, 0x13, 0x79, 0xfd, 0xed, 0xd3, 0xa3, 0x2a]),
    (11, [0x75, 0x5c, 0x00, 0x1f, 0x4a, 0xe3, 0xc8, 0x84, 0x3e, 0x5a, 0x50, 0xdd, 0x6a, 0xa2, 0xfa, 0x23, 0x89, 0x3d, 0xd3, 0xad]),
    (12, [0x38, 0x4f, 0xcd, 0x16, 0x0a, 0xb3, 0xb3, 0x31, 0x74, 0xea, 0x27, 0x9a, 0xd2, 0x60, 0x52, 0xee, 0xe1, 0x91, 0x50, 0x8a]),
    (13, [0x89, 0x7b, 0x99, 0x63, 0x12, 0x95, 0xd2, 0x04, 0xdb, 0x13, 0xe8, 0x63, 0xb2, 0x96, 0xa0, 0x9e, 0x70, 0xab, 0x1d, 0x65]),
    (14, [0x12, 0x8c, 0x48, 0x4f, 0xf6, 0x9f, 0xcd, 0xc1, 0xf8, 0x2c, 0xd3, 0x78, 0x15, 0x95, 0xca, 0xc5, 0x18, 0x5e, 0x68, 0x8f]),
    (15, [0x7e, 0x13, 0xc0, 0x03, 0xa8, 0x25, 0x6c, 0xd4, 0x21, 0x05, 0x55, 0x63, 0xc5, 0xda, 0x65, 0x71, 0xd5, 0x07, 0x13, 0xc9]),
    (16, [0x34, 0x99, 0xc6, 0x0e, 0xea, 0x22, 0x74, 0x53, 0xc7, 0x79, 0xde, 0x50, 0xfc, 0x84, 0xe2, 0x17, 0xe9, 0xa5, 0x3a, 0x18]),
    (17, [0x32, 0x1a, 0x61, 0x8b, 0xa6, 0x83, 0x0d, 0xe9, 0x00, 0x73, 0x8b, 0x08, 0x14, 0xd0, 0xc9, 0xf2, 0x8f, 0xf2, 0xfe, 0xce]),
    (18, [0x04, 0x78, 0x09, 0x5c, 0x8e, 0xce, 0x0b, 0xbc, 0x11, 0xf9, 0x46, 0x63, 0xac, 0x2c, 0x4f, 0x10, 0xb2, 0x96, 0x66, 0xde]),
    (19, [0x13, 0x35, 0xbf, 0xa6, 0x26, 0x71, 0xb0, 0x01, 0x5c, 0x6e, 0x20, 0x76, 0x6c, 0x07, 0x03, 0x58, 0x68, 0xed, 0xb8, 0xf4]),
    (20, [0x38, 0x66, 0x6b, 0x8b, 0xa5, 0x00, 0xfa, 0xa5, 0xc2, 0x40, 0x6f, 0x45, 0x75, 0xd4, 0x2a, 0x92, 0x37, 0x98, 0x44, 0xc2]),
    (21, [0x03, 0x5a, 0x4e, 0xe5, 0xd6, 0x08, 0x16, 0x87, 0x8c, 0xae, 0xc1, 0x61, 0xd6, 0xcb, 0x8e, 0x00, 0xe9, 0xcc, 0x53, 0x9b]),
    (22, [0x8c, 0x2a, 0x4e, 0x5c, 0x8f, 0x21, 0x0b, 0x6a, 0xaa, 0x6c, 0x95, 0xe1, 0xc8, 0xe2, 0x13, 0x51, 0x95, 0x9f, 0x45, 0x41]),
    (23, [0x85, 0xe3, 0x73, 0x7b, 0xb8, 0xab, 0x36, 0xe2, 0x86, 0x65, 0x01, 0xe5, 0x17, 0xc4, 0x6f, 0xff, 0xc0, 0x85, 0x31, 0x3e]),
    (24, [0xb1, 0xc7, 0x6a, 0xec, 0x76, 0x74, 0x86, 0x5d, 0x53, 0x46, 0xb3, 0xb0, 0xd1, 0xcb, 0x2c, 0x22, 0x3c, 0x53, 0xe7, 0x3e]),
    (25, [0x44, 0xf4, 0x64, 0x7e, 0x15, 0x42, 0xa7, 0x9d, 0x7d, 0x68, 0xce, 0xb7, 0xf7, 0x5d, 0x1d, 0xbf, 0x77, 0xfd, 0xeb, 0xfc]),
    (26, [0xde, 0x82, 0x80, 0xc3, 0xa1, 0xc7, 0xdb, 0x37, 0x7f, 0x1e, 0xc7, 0x10, 0x7c, 0x7f, 0xb6, 0x2d, 0x37, 0x4c, 0xc0, 0x9c]),
    (27, [0x52, 0xa0, 0x0b, 0x84, 0x61, 0x59, 0x3c, 0xe3, 0x34, 0x09, 0xd7, 0xc5, 0xd0, 0x41, 0x16, 0x99, 0xcb, 0xf9, 0xcd, 0xa3]),
    (28, [0x06, 0x58, 0x77, 0x51, 0xce, 0x11, 0xa8, 0x70, 0x3a, 0xbc, 0x64, 0xca, 0xb5, 0x5b, 0x0b, 0x96, 0xd8, 0x83, 0x41, 0xaa]),
    (29, [0x49, 0x8a, 0x75, 0xf3, 0x14, 0xa6, 0x45, 0x67, 0x1b, 0xc7, 0x9a, 0x11, 0x8d, 0xf3, 0x85, 0xd0, 0xd9, 0x94, 0x84, 0x84]),
    (30, [0xcd, 0x76, 0x23, 0x63, 0xc1, 0xc1, 0x1e, 0xcb, 0x48, 0x61, 0x15, 0x83, 0x52, 0x0b, 0xba, 0x11, 0x1f, 0x00, 0x34, 0xd4]),
    (31, [0x65, 0xcf, 0x77, 0x1a, 0xd2, 0xcc, 0x0b, 0x1e, 0x8f, 0x89, 0x36, 0x1e, 0x3b, 0x7b, 0xec, 0x23, 0x65, 0xb3, 0xad, 0x24]),
    (32, [0x68, 0xf8, 0x4a, 0x59, 0xa3, 0xca, 0x2d, 0x0e, 0x5c, 0xb1, 0x64, 0x6f, 0xbb, 0x16, 0x4d, 0xa4, 0x09, 0xb5, 0xd8, 0xf2]),
    (33, [0x23, 0x68, 0xa1, 0xac, 0x71, 0xc6, 0x8c, 0x4b, 0x47, 0xb4, 0xfb, 0x28, 0x06, 0x50, 0x8e, 0x0e, 0xb4, 0x47, 0xaa, 0x64]),
    (34, [0x82, 0xd5, 0x34, 0x3f, 0x4b, 0x2f, 0x0f, 0xcf, 0x6e, 0x28, 0x67, 0x2d, 0x1f, 0x1a, 0x10, 0xc4, 0x34, 0xf2, 0x13, 0xd5]),
    (35, [0xf4, 0xd3, 0xe0, 0x57, 0xab, 0xac, 0x51, 0x09, 0xb7, 0xe9, 0x53, 0x57, 0x8f, 0xa9, 0x79, 0x68, 0xea, 0x34, 0xf4, 0x3a]),
    (36, [0x6c, 0x78, 0x3c, 0xe5, 0xcc, 0x13, 0xea, 0x5c, 0xe5, 0x72, 0xed, 0xdf, 0xab, 0xa0, 0x2f, 0x9d, 0x1b, 0xb9, 0x09, 0x05]),
    (37, [0x9e, 0x55, 0xbf, 0x6a, 0xb8, 0xf1, 0x4b, 0x37, 0xcc, 0x6f, 0x69, 0xeb, 0x73, 0x74, 0xbe, 0x6c, 0x5c, 0xbd, 0x2d, 0x07]),
    (38, [0x12, 0x90, 0xc2, 0x89, 0x10, 0xa6, 0xc1, 0x2c, 0x9a, 0x13, 0x1f, 0x0e, 0xcb, 0x52, 0x31, 0x14, 0xf2, 0x0f, 0x14, 0xc2]),
    (39, [0x4f, 0x5f, 0xc7, 0x5b, 0xd3, 0xc9, 0x3b, 0xcc, 0xc0, 0x9f, 0xc2, 0xde, 0x9c, 0x95, 0x44, 0x24, 0x56, 0x05, 0x3f, 0xaf]),
    (40, [0xa5, 0x65, 0x59, 0x41, 0x8d, 0xc7, 0x90, 0x8c, 0xe5, 0xf0, 0xb2, 0x4b, 0x05, 0xc7, 0x8e, 0x05, 0x5c, 0xb8, 0x63, 0xdc]),
    (41, [0x52, 0xce, 0xdd, 0x6b, 0x11, 0x0e, 0x43, 0x30, 0xb5, 0x18, 0x64, 0x78, 0x73, 0x6a, 0xfa, 0x52, 0x03, 0xc4, 0xf9, 0xea]),
    (42, [0x32, 0xe0, 0x67, 0xe0, 0x41, 0x49, 0x32, 0xc3, 0xed, 0xd9, 0x5f, 0xc4, 0x17, 0x6a, 0x54, 0xbf, 0xf1, 0xdd, 0xfe, 0x29]),
    (43, [0x7b, 0xd2, 0x58, 0xf2, 0xf4, 0xcc, 0x4b, 0x02, 0xfc, 0xa4, 0xea, 0x15, 0x7f, 0x55, 0xf6, 0xd8, 0x8d, 0x26, 0xd9, 0x54]),
    (44, [0xdf, 0x51, 0xa1, 0x9b, 0x29, 0x15, 0x86, 0xbf, 0x46, 0x45, 0x0a, 0xec, 0x1d, 0x77, 0x5f, 0x3e, 0x02, 0x79, 0x9b, 0x55]),
    (45, [0x46, 0x42, 0xfe, 0x68, 0xc5, 0x7c, 0xd0, 0x1f, 0xc6, 0x8f, 0xc1, 0x1b, 0x7f, 0x22, 0xb9, 0x40, 0x32, 0x8a, 0x7c, 0xc4]),
    (46, [0x03, 0xa4, 0xde, 0x84, 0xc1, 0x89, 0xa8, 0x36, 0xea, 0xee, 0x64, 0x30, 0x41, 0xb3, 0x4a, 0xd2, 0x38, 0x6d, 0xb7, 0x0d]),
    (47, [0x25, 0x88, 0x3f, 0x7a, 0x0e, 0x73, 0x2e, 0x9a, 0xb1, 0x0e, 0x59, 0x4e, 0xa5, 0x94, 0x25, 0xdf, 0xe4, 0xd9, 0x03, 0x59]),
    (48, [0x3e, 0x3d, 0x6e, 0x12, 0xb9, 0x33, 0x13, 0x3d, 0xe2, 0xca, 0xa2, 0x48, 0xea, 0x12, 0xbd, 0x19, 0x3a, 0x67, 0xf2, 0x06]),
    (49, [0x1e, 0x66, 0x69, 0x34, 0xc5, 0xa3, 0x5f, 0x50, 0x9a, 0xa3, 0x1b, 0xbd, 0x9a, 0xf8, 0xa3, 0x7a, 0x1e, 0xd1, 0x3b, 0xa6]),
    (50, [0x6c, 0x17, 0x73, 0x54, 0x15, 0x79, 0x89, 0xa2, 0xc6, 0xcd, 0x7b, 0xac, 0x80, 0x46, 0x5b, 0x13, 0xbe, 0xa2, 0x58, 0x32]),
    (51, [0xac, 0xa3, 0x2b, 0x50, 0x1c, 0x23, 0x1e, 0xf8, 0xe2, 0xd8, 0x70, 0x3e, 0x71, 0x41, 0x5b, 0xfb, 0xe4, 0xcc, 0xbc, 0x64]),
    (52, [0xe6, 0x47, 0x9c, 0x70, 0xbb, 0xac, 0x66, 0x2e, 0x4c, 0xc1, 0x34, 0xcb, 0x8b, 0xda, 0xad, 0xe5, 0x9f, 0xf5, 0x5b, 0x66]),
    (53, [0xd9, 0xb6, 0x6a, 0x08, 0x01, 0x45, 0x9c, 0x80, 0x94, 0x39, 0x8e, 0xf8, 0xf0, 0x47, 0x00, 0xa8, 0x56, 0x9c, 0x99, 0x06]),
    (54, [0xb0, 0x5d, 0x71, 0xc6, 0x49, 0x79, 0xcb, 0x95, 0xfa, 0x74, 0xa3, 0x3c, 0xdb, 0x31, 0xa4, 0x0d, 0x25, 0x8a, 0xe0, 0x2e]),
    (55, [0xc1, 0xc8, 0xbb, 0xdc, 0x22, 0x79, 0x6e, 0x28, 0xc0, 0xe1, 0x51, 0x63, 0xd2, 0x08, 0x99, 0xb6, 0x56, 0x21, 0xd6, 0x5a]),
    (56, [0xc2, 0xdb, 0x33, 0x0f, 0x60, 0x83, 0x85, 0x4c, 0x99, 0xd4, 0xb5, 0xbf, 0xb6, 0xe8, 0xf2, 0x9f, 0x20, 0x1b, 0xe6, 0x99]),
    (57, [0xf0, 0x8f, 0x24, 0x90, 0x8d, 0x68, 0x25, 0x55, 0x11, 0x1b, 0xe7, 0xff, 0x6f, 0x00, 0x4e, 0x78, 0x28, 0x3d, 0x98, 0x9a]),
    (58, [0x5e, 0xe0, 0xf8, 0x89, 0x5f, 0x4e, 0x1a, 0xae, 0x6a, 0x66, 0x61, 0xde, 0x5c, 0x43, 0x2e, 0x34, 0x18, 0x8a, 0x5a, 0x2d]),
    (59, [0xdb, 0xc8, 0xb8, 0xf5, 0x9f, 0xf8, 0x5a, 0x2b, 0x14, 0x48, 0xed, 0x87, 0x34, 0x84, 0xb1, 0x4b, 0xf0, 0x50, 0x72, 0x46]),
    (60, [0x13, 0xd9, 0x56, 0x03, 0x3d, 0x9a, 0xf4, 0x49, 0xbf, 0xe2, 0xc4, 0xef, 0x78, 0xc1, 0x7c, 0x20, 0x46, 0x9c, 0x4b, 0xf1]),
    (61, [0xae, 0xab, 0x14, 0x1d, 0xb2, 0x8a, 0xf3, 0x35, 0x32, 0x83, 0xb5, 0xcc, 0xb2, 0xa3, 0x22, 0xdf, 0x0b, 0x9b, 0x5f, 0x56]),
    (62, [0x67, 0xb4, 0xb3, 0x92, 0x3f, 0xa1, 0x78, 0xd7, 0x88, 0xa9, 0x61, 0x1b, 0x76, 0x44, 0x6c, 0x96, 0x43, 0x10, 0x71, 0xf2]),
    (63, [0x03, 0xf0, 0x9f, 0x5b, 0x15, 0x8a, 0x7a, 0x8c, 0xda, 0xd9, 0x20, 0xbd, 0xdc, 0x29, 0xb8, 0x1c, 0x18, 0xa5, 0x51, 0xf5]),
    (64, [0x00, 0x98, 0xba, 0x82, 0x4b, 0x5c, 0x16, 0x42, 0x7b, 0xd7, 0xa1, 0x12, 0x2a, 0x5a, 0x44, 0x2a, 0x25, 0xec, 0x64, 0x4d]),
    (65, [0x11, 0x65, 0x53, 0x26, 0xc7, 0x08, 0xd7, 0x03, 0x19, 0xbe, 0x26, 0x10, 0xe8, 0xa5, 0x7d, 0x9a, 0x5b, 0x95, 0x9d, 0x3b]),
    (66, [0xa4, 0xe7, 0x7d, 0x9c, 0x0c, 0x93, 0x44, 0x92, 0x1a, 0x0a, 0xc9, 0x98, 0xb4, 0x42, 0xad, 0x57, 0x2a, 0xfd, 0xc5, 0xfb]),
    (67, [0xc7, 0x0c, 0xc6, 0x2a, 0x2e, 0xcb, 0x15, 0xf4, 0xbf, 0x1b, 0x70, 0x90, 0x4d, 0xd6, 0x21, 0x37, 0x3d, 0x79, 0xf3, 0x11]),
    (68, [0xdc, 0xa1, 0xc8, 0x21, 0xb7, 0x97, 0x0a, 0x33, 0xa9, 0xa0, 0x52, 0x48, 0x92, 0xce, 0x7e, 0x49, 0x58, 0x15, 0x91, 0xfd]),
    (69, [0x16, 0x5f, 0x93, 0x2e, 0xb7, 0xf8, 0x2c, 0x26, 0xd8, 0x16, 0x9a, 0xbf, 0xe3, 0xb6, 0x65, 0xd9, 0x2e, 0xa8, 0xcf, 0x4a]),
    (70, [0xed, 0x6c, 0x69, 0xd9, 0xe8, 0xb4, 0x37, 0x3a, 0xf8, 0x63, 0x03, 0xdf, 0xaa, 0x35, 0x28, 0xdf, 0xbc, 0x12, 0x99, 0x02]),
    (71, [0x0d, 0xfc, 0x17, 0xce, 0x9e, 0xac, 0xa1, 0x57, 0x0d, 0xe9, 0x57, 0x21, 0x9f, 0x0c, 0x65, 0xc0, 0xc1, 0xf1, 0x36, 0x54]),
        ];
        for &(len, expected) in VECTORS {
            let message = vec![b'a'; len];
            assert_eq!(
                sha1(&message),
                expected,
                "sha1 disagrees with the reference at length {len}"
            );
        }
    }

    /// SHA-1 block-boundary lengths.
    ///
    /// A SHA-1 message is padded with a 1 bit, then zeroes, then a 64-bit bit-length, so a
    /// message of 55 or 56 bytes is the first length where the padding itself crosses a
    /// 64-byte block. Those are the lengths an implementation actually gets wrong, so they
    /// are what this test pins. 63/64 is the same boundary seen from the other side.
    ///
    /// The expected digests are GROUND TRUTH from an independent SHA-1 implementation
    /// (.NET `System.Security.Cryptography.SHA1.ComputeHash`), not from this crate — an
    /// expectation derived from the code under test would only prove the code agrees with
    /// itself.
    #[test]
    fn sha1_boundary_lengths() {
        // 55 bytes: the 0x80 marker and length still fit inside the first block.
        assert_eq!(
            sha1(b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
            [
                0xc1, 0xc8, 0xbb, 0xdc, 0x22, 0x79, 0x6e, 0x28, 0xc0, 0xe1, 0x51, 0x63, 0xd2, 0x08,
                0x99, 0xb6, 0x56, 0x21, 0xd6, 0x5a
            ]
        );
        // 56 bytes: padding spills into a second block. One byte longer than the previous
        // case, and a completely different digest — this is the real regression guard.
        assert_eq!(
            sha1(b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
            [
                0xc2, 0xdb, 0x33, 0x0f, 0x60, 0x83, 0x85, 0x4c, 0x99, 0xd4, 0xb5, 0xbf, 0xb6, 0xe8,
                0xf2, 0x9f, 0x20, 0x1b, 0xe6, 0x99
            ]
        );
        // 63 bytes: fills all but one byte of a block.
        assert_eq!(
            sha1(b"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
            [
                0x95, 0x6b, 0x36, 0xad, 0xe6, 0xe3, 0xe4, 0xb7, 0x81, 0x8c, 0xed, 0x2d, 0x61, 0x1f,
                0xb9, 0x5e, 0x8a, 0xbc, 0x2b, 0xd0
            ]
        );
        // 64 bytes: exactly one full block, so the length is carried into a second.
        assert_eq!(
            sha1(b"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
            [
                0x9d, 0x68, 0x2f, 0xf9, 0xa7, 0x01, 0x86, 0x03, 0x02, 0x31, 0x76, 0xb8, 0xc1, 0x29,
                0x26, 0xc6, 0xa1, 0x55, 0x10, 0xee
            ]
        );
    }

    #[test]
    fn frame_round_trip() {
        let body = encode_init_connect(CLIENT_ID, CLIENT_VERSION, true, 0);
        let frame = build_frame(proto_id::INIT_CONNECT, 7, &body);
        assert_eq!(frame.len(), HEAD_LEN + body.len());
        let parsed = parse_frame(&frame).unwrap().unwrap().0;
        assert_eq!(parsed.body, body);
        assert_eq!(parse_frame(&frame[..HEAD_LEN]).unwrap(), None);
        assert_eq!(parse_frame(&[]).unwrap(), None);
        assert_eq!(parse_frame(&[b'X', b'Y']).unwrap_err(), FrameError::BadMagic);
    }

    #[test]
    fn init_connect_response_parses() {
        let mut s2c = Vec::new();
        field_varint(&mut s2c, 1, 41000);
        field_varint(&mut s2c, 2, 1234567890);
        field_varint(&mut s2c, 3, 99);
        field_string(&mut s2c, 4, "0123456789abcdef");
        field_varint(&mut s2c, 5, 10);
        field_varint(&mut s2c, 7, 2);
        let mut body = Vec::new();
        field_varint(&mut body, 1, 0);
        field_string(&mut body, 2, "OK");
        field_varint(&mut body, 3, 0);
        field_bytes(&mut body, 4, &s2c);
        let env = parse_response_envelope(&body).unwrap();
        assert_eq!(env.ret_type, 0);
        assert_eq!(env.ret_msg, "OK");
        let info = parse_init_connect_s2c(env.s2c.as_deref().unwrap()).unwrap();
        assert_eq!(info.server_ver, 41000);
        assert_eq!(info.login_user_id, 1234567890);
        assert_eq!(info.conn_id, 99);
        assert_eq!(info.conn_key, "0123456789abcdef");
        assert_eq!(info.keep_alive_interval, 10);
        assert_eq!(info.user_attribution, 2);
    }

    #[test]
    fn negative_ret_type_parses() {
        let mut s2c = Vec::new();
        field_varint(&mut s2c, 1, 0);
        let mut body = Vec::new();
        field_bytes(&mut body, 4, &s2c);
        let env = parse_response_envelope(&body).unwrap();
        assert_eq!(env.ret_type, -400);
    }

    #[test]
    fn qot_sub_encodes() {
        let secs = vec![Security { market: 11, code: "AAPL".into() }];
        let body = encode_qot_sub(&secs, &[1, 4], true, true, true);
        assert!(!body.is_empty());
        assert_eq!(
            parse_security(&mut Reader::new(&encode_security(11, "AAPL"))).unwrap(),
            Security { market: 11, code: "AAPL".into() }
        );
    }

    #[test]
    fn order_book_s2c_parses() {
        let mut s2c = Vec::new();
        field_bytes(&mut s2c, 1, &encode_security(11, "AAPL"));
        let mut bid0 = Vec::new();
        let write_double_field = |out: &mut Vec<u8>, f: u32, v: f64| {
            let bytes = v.to_le_bytes();
            write_varint(out, ((f as u64) << 3) | 1);
            out.extend_from_slice(&bytes);
        };
        write_double_field(&mut bid0, 1, 183.25);
        field_varint(&mut bid0, 2, 500);
        field_varint(&mut bid0, 3, 7);
        let mut ask0 = Vec::new();
        write_double_field(&mut ask0, 1, 183.31);
        field_varint(&mut ask0, 2, 900);
        field_varint(&mut ask0, 3, 3);
        field_bytes(&mut s2c, 2, &ask0);
        field_bytes(&mut s2c, 3, &bid0);
        write_double_field(&mut s2c, 5, 1.0);
        let ob = parse_order_book_s2c(&s2c).unwrap();
        assert_eq!(ob.security, Security { market: 11, code: "AAPL".into() });
        assert_eq!(ob.asks.len(), 1);
        assert_eq!(ob.bids.len(), 1);
        assert_eq!(ob.asks[0].price, 183.31);
        assert_eq!(ob.asks[0].volume, 900);
        assert_eq!(ob.asks[0].order_count, 3);
        assert_eq!(ob.bids[0].price, 183.25);
        assert_eq!(ob.bids[0].volume, 500);
        assert_eq!(ob.bids[0].order_count, 7);
        assert_eq!(ob.svr_recv_time_timestamp, 1.0);
    }

    #[test]
    fn global_state_parses() {
        let mut s2c = Vec::new();
        field_varint(&mut s2c, 1, 3);
        field_varint(&mut s2c, 2, 8);
        field_varint(&mut s2c, 6, 1);
        field_varint(&mut s2c, 7, 0);
        field_varint(&mut s2c, 8, 41000);
        field_varint(&mut s2c, 10, 1_700_000_000);
        let gs = parse_global_state_s2c(&s2c).unwrap();
        assert_eq!(gs.market_hk, 3);
        assert_eq!(gs.market_us, 8);
        assert!(gs.qot_logined);
        assert_eq!(gs.server_ver, 41000);
        assert_eq!(gs.time_ms, 1_700_000_000_000);
    }

    #[test]
    fn kl_s2c_parses() {
        let mut s2c = Vec::new();
        field_bytes(&mut s2c, 1, &encode_security(11, "AAPL"));
        let mut kl = Vec::new();
        field_string(&mut kl, 1, "2024-01-15 09:31:00");
        field_varint(&mut kl, 2, 0);
        let d = |out: &mut Vec<u8>, f: u32, v: f64| {
            let bytes = v.to_le_bytes();
            write_varint(out, ((f as u64) << 3) | 1);
            out.extend_from_slice(&bytes);
        };
        d(&mut kl, 4, 190.0);
        d(&mut kl, 3, 190.5);
        d(&mut kl, 5, 189.9);
        d(&mut kl, 6, 190.2);
        field_varint(&mut kl, 8, 1234);
        d(&mut kl, 9, 234_567.0);
        d(&mut kl, 13, 1_705_310_660.0);
        field_bytes(&mut s2c, 2, &kl);
        let r = parse_kl_s2c(&s2c).unwrap();
        assert_eq!(r.kls.len(), 1);
        assert_eq!(r.kls[0].open_price, 190.0);
        assert_eq!(r.kls[0].close_price, 190.2);
        assert_eq!(r.kls[0].volume, 1234);
        assert_eq!(r.kls[0].timestamp, 1_705_310_660.0);
    }

    #[test]
    fn session_phase_mapping() {
        assert_eq!(session_phase_from_us_state(6), "CLOSED");
        assert_eq!(session_phase_from_us_state(8), "PRE_MARKET");
        assert_eq!(session_phase_from_us_state(3), "REGULAR");
        assert_eq!(session_phase_from_us_state(10), "AFTER_HOURS");
        assert_eq!(session_phase_from_us_state(37), "AFTER_HOURS");
        assert_eq!(session_phase_from_us_state(0), "CLOSED");
    }

    #[test]
    fn normalize_security_handles_prefix() {
        assert_eq!(normalize_security("aapl").unwrap(), (11, "AAPL".to_string()));
        assert_eq!(normalize_security("US.AAPL").unwrap(), (11, "AAPL".to_string()));
        assert!(normalize_security("").is_err());
        assert!(normalize_security("US.").is_err());
        assert!(normalize_security("HK.00700").is_err());
    }

    #[test]
    fn sha1_matches_frame() {
        let body = b"hello";
        let frame = build_frame(1, 1, body);
        assert_eq!(&frame[16..36], &sha1(body));
    }
}