// Paper Party — Webull streaming protocol: protobuf message parsing + minimal MQTT 3.1.1.
//
// The Webull streaming feed is MQTT over TLS. Subscriptions are managed out-of-band over
// the signed HTTP API (the SDK never sends an MQTT SUBSCRIBE); the broker then pushes
// PUBLISH frames whose topic identifies the payload type. Payloads are protobuf messages
// (Basic / Snapshot / Quote / Tick). Parsing reuses the crate's protobuf `Reader` (shared
// with the Moomoo protocol) so no protobuf runtime is added.

use crate::moomoo::protocol::Reader;

// ---------------------------------------------------------------------------
// Protobuf messages
// ---------------------------------------------------------------------------

fn read_string(reader: &mut Reader<'_>) -> String {
    reader
        .length_delimited()
        .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
        .unwrap_or_default()
}

#[derive(Debug, Clone, Default)]
pub struct Basic {
    pub symbol: String,
    pub instrument_id: String,
    pub timestamp: String,
    pub trading_session: String,
}

fn parse_basic(bytes: &[u8]) -> Basic {
    let mut basic = Basic::default();
    let mut reader = Reader::new(bytes);
    while !reader.is_empty() {
        let Ok((field, wire)) = reader.tag() else { break };
        match (field, wire) {
            (1, 2) => basic.symbol = read_string(&mut reader),
            (2, 2) => basic.instrument_id = read_string(&mut reader),
            (3, 2) => basic.timestamp = read_string(&mut reader),
            (4, 2) => basic.trading_session = read_string(&mut reader),
            _ => {
                if reader.skip(wire).is_err() {
                    break;
                }
            }
        }
    }
    basic
}

#[derive(Debug, Clone, Default)]
pub struct MsgSnapshot {
    pub basic: Basic,
    pub trade_time: String,
    pub price: String,
    pub open: String,
    pub high: String,
    pub low: String,
    pub pre_close: String,
    pub volume: String,
    pub change: String,
}

pub fn parse_snapshot(bytes: &[u8]) -> MsgSnapshot {
    let mut msg = MsgSnapshot::default();
    let mut reader = Reader::new(bytes);
    while !reader.is_empty() {
        let Ok((field, wire)) = reader.tag() else { break };
        match (field, wire) {
            (1, 2) => {
                if let Ok(inner) = reader.length_delimited() {
                    msg.basic = parse_basic(inner);
                }
            }
            (2, 2) => msg.trade_time = read_string(&mut reader),
            (3, 2) => msg.price = read_string(&mut reader),
            (4, 2) => msg.open = read_string(&mut reader),
            (5, 2) => msg.high = read_string(&mut reader),
            (6, 2) => msg.low = read_string(&mut reader),
            (7, 2) => msg.pre_close = read_string(&mut reader),
            (8, 2) => msg.volume = read_string(&mut reader),
            (9, 2) => msg.change = read_string(&mut reader),
            _ => {
                if reader.skip(wire).is_err() {
                    break;
                }
            }
        }
    }
    msg
}

#[derive(Debug, Clone, Default)]
pub struct AskBid {
    pub price: String,
    pub size: String,
}

fn parse_ask_bid(bytes: &[u8]) -> AskBid {
    let mut level = AskBid::default();
    let mut reader = Reader::new(bytes);
    while !reader.is_empty() {
        let Ok((field, wire)) = reader.tag() else { break };
        match (field, wire) {
            (1, 2) => level.price = read_string(&mut reader),
            (2, 2) => level.size = read_string(&mut reader),
            _ => {
                if reader.skip(wire).is_err() {
                    break;
                }
            }
        }
    }
    level
}

#[derive(Debug, Clone, Default)]
pub struct MsgQuote {
    pub basic: Basic,
    pub asks: Vec<AskBid>,
    pub bids: Vec<AskBid>,
}

pub fn parse_quote(bytes: &[u8]) -> MsgQuote {
    let mut msg = MsgQuote::default();
    let mut reader = Reader::new(bytes);
    while !reader.is_empty() {
        let Ok((field, wire)) = reader.tag() else { break };
        match (field, wire) {
            (1, 2) => {
                if let Ok(inner) = reader.length_delimited() {
                    msg.basic = parse_basic(inner);
                }
            }
            (2, 2) => {
                if let Ok(inner) = reader.length_delimited() {
                    msg.asks.push(parse_ask_bid(inner));
                }
            }
            (3, 2) => {
                if let Ok(inner) = reader.length_delimited() {
                    msg.bids.push(parse_ask_bid(inner));
                }
            }
            _ => {
                if reader.skip(wire).is_err() {
                    break;
                }
            }
        }
    }
    msg
}

#[derive(Debug, Clone, Default)]
pub struct MsgTick {
    pub basic: Basic,
    pub time: String,
    pub price: String,
    pub volume: String,
    pub side: String,
}

pub fn parse_tick(bytes: &[u8]) -> MsgTick {
    let mut msg = MsgTick::default();
    let mut reader = Reader::new(bytes);
    while !reader.is_empty() {
        let Ok((field, wire)) = reader.tag() else { break };
        match (field, wire) {
            (1, 2) => {
                if let Ok(inner) = reader.length_delimited() {
                    msg.basic = parse_basic(inner);
                }
            }
            (2, 2) => msg.time = read_string(&mut reader),
            (3, 2) => msg.price = read_string(&mut reader),
            (4, 2) => msg.volume = read_string(&mut reader),
            (5, 2) => msg.side = read_string(&mut reader),
            _ => {
                if reader.skip(wire).is_err() {
                    break;
                }
            }
        }
    }
    msg
}

// ---------------------------------------------------------------------------
// MQTT 3.1.1 framing
// ---------------------------------------------------------------------------

pub const PACKET_CONNACK: u8 = 2;
pub const PACKET_PUBLISH: u8 = 3;

fn encode_remaining_length(mut len: usize) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let mut byte = (len % 128) as u8;
        len /= 128;
        if len > 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if len == 0 {
            break;
        }
    }
    out
}

fn write_mqtt_string(out: &mut Vec<u8>, value: &str) {
    out.extend_from_slice(&(value.len() as u16).to_be_bytes());
    out.extend_from_slice(value.as_bytes());
}

/// CONNECT with username + password + clean session. The SDK sends the app key as the
/// username and a random value as the password (never the secret).
pub fn encode_connect(client_id: &str, username: &str, password: &str) -> Vec<u8> {
    let mut variable_header = Vec::new();
    write_mqtt_string(&mut variable_header, "MQTT");
    variable_header.push(4u8); // protocol level 3.1.1
    variable_header.push(0b1100_0010); // username | password | clean session
    variable_header.extend_from_slice(&60u16.to_be_bytes());

    let mut payload = Vec::new();
    write_mqtt_string(&mut payload, client_id);
    write_mqtt_string(&mut payload, username);
    write_mqtt_string(&mut payload, password);

    let mut out = vec![0x10u8];
    out.extend_from_slice(&encode_remaining_length(variable_header.len() + payload.len()));
    out.extend_from_slice(&variable_header);
    out.extend_from_slice(&payload);
    out
}

pub fn encode_pingreq() -> Vec<u8> {
    vec![0xC0, 0x00]
}

pub fn encode_disconnect() -> Vec<u8> {
    vec![0xE0, 0x00]
}

pub fn encode_puback(packet_id: u16) -> Vec<u8> {
    let mut out = vec![0x40, 0x02];
    out.extend_from_slice(&packet_id.to_be_bytes());
    out
}

#[derive(Debug, Clone)]
pub struct Publish {
    pub topic: String,
    pub packet_id: u16,
    pub qos: u8,
    pub payload: Vec<u8>,
}

/// Decodes the variable header + payload of a PUBLISH packet (the fixed header has already
/// been consumed by the reader loop).
pub fn parse_publish(flags: u8, data: &[u8]) -> Option<Publish> {
    if data.len() < 2 {
        return None;
    }
    let topic_len = u16::from_be_bytes([data[0], data[1]]) as usize;
    if data.len() < 2 + topic_len {
        return None;
    }
    let topic = String::from_utf8_lossy(&data[2..2 + topic_len]).into_owned();
    let mut pos = 2 + topic_len;
    let qos = (flags >> 1) & 0x03;
    let mut packet_id = 0u16;
    if qos > 0 {
        if data.len() < pos + 2 {
            return None;
        }
        packet_id = u16::from_be_bytes([data[pos], data[pos + 1]]);
        pos += 2;
    }
    Some(Publish {
        topic,
        packet_id,
        qos,
        payload: data[pos..].to_vec(),
    })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn put_varint(out: &mut Vec<u8>, mut value: u64) {
        loop {
            let mut byte = (value & 0x7f) as u8;
            value >>= 7;
            if value > 0 {
                byte |= 0x80;
            }
            out.push(byte);
            if value == 0 {
                break;
            }
        }
    }

    /// Encodes a length-delimited protobuf field: key + length + bytes.
    fn write_field(out: &mut Vec<u8>, field: u32, bytes: &[u8]) {
        put_varint(out, ((field as u64) << 3) | 2);
        put_varint(out, bytes.len() as u64);
        out.extend_from_slice(bytes);
    }

    fn proto_string(field: u32, value: &str) -> Vec<u8> {
        let mut out = Vec::new();
        write_field(&mut out, field, value.as_bytes());
        out
    }

    fn proto_message(field: u32, message: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        write_field(&mut out, field, message);
        out
    }

    #[test]
    fn parses_snapshot_payload() {
        let basic = {
            let mut b = proto_string(1, "AAPL");
            b.extend(proto_string(4, "RTH"));
            b
        };
        let mut payload = proto_message(1, &basic);
        payload.extend(proto_string(3, "337.6800"));
        payload.extend(proto_string(8, "8730017"));

        let parsed = parse_snapshot(&payload);
        assert_eq!(parsed.basic.symbol, "AAPL");
        assert_eq!(parsed.basic.trading_session, "RTH");
        assert_eq!(parsed.price, "337.6800");
        assert_eq!(parsed.volume, "8730017");
    }

    #[test]
    fn parses_quote_payload_with_book() {
        let basic = proto_string(1, "AAPL");
        let mut ask = proto_string(1, "337.69");
        ask.extend(proto_string(2, "130"));
        let mut bid = proto_string(1, "337.67");
        bid.extend(proto_string(2, "10"));
        let mut payload = proto_message(1, &basic);
        payload.extend(proto_message(2, &ask));
        payload.extend(proto_message(3, &bid));

        let parsed = parse_quote(&payload);
        assert_eq!(parsed.basic.symbol, "AAPL");
        assert_eq!(parsed.asks[0].price, "337.69");
        assert_eq!(parsed.asks[0].size, "130");
        assert_eq!(parsed.bids[0].price, "337.67");
    }

    #[test]
    fn parses_tick_payload() {
        let basic = proto_string(1, "AAPL");
        let mut payload = proto_message(1, &basic);
        payload.extend(proto_string(2, "1790001669825"));
        payload.extend(proto_string(3, "337.68"));
        payload.extend(proto_string(4, "100"));
        payload.extend(proto_string(5, "BUY"));

        let parsed = parse_tick(&payload);
        assert_eq!(parsed.basic.symbol, "AAPL");
        assert_eq!(parsed.price, "337.68");
        assert_eq!(parsed.volume, "100");
        assert_eq!(parsed.side, "BUY");
    }

    #[test]
    fn parses_publish_packet() {
        // topic "quote" (len 5), qos 0, payload bytes.
        let mut data = vec![0x00, 0x05];
        data.extend_from_slice(b"quote");
        data.extend_from_slice(&[0xAA, 0xBB]);
        let publish = parse_publish(0x00, &data).expect("publish");
        assert_eq!(publish.topic, "quote");
        assert_eq!(publish.qos, 0);
        assert_eq!(publish.payload, vec![0xAA, 0xBB]);
    }

    #[test]
    fn encodes_mqtt_connect() {
        let packet = encode_connect("abc", "key", "pw");
        assert_eq!(packet[0], 0x10);
        assert_eq!(&packet[2..8], b"\x00\x04MQTT");
        assert_eq!(packet[8], 4); // protocol level 3.1.1
        assert_eq!(packet[9], 0b1100_0010); // username | password | clean session
        assert!(packet.windows(3).any(|w| w == b"abc"));
        assert!(packet.windows(3).any(|w| w == b"key"));
        assert!(packet.windows(2).any(|w| w == b"pw"));
    }
}
