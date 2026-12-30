//! Standard padded base64 encoding for TUS `Upload-Metadata`.
//!
//! Encoding only, ~20 lines: a whole dependency for one header would fail the
//! "deps minimal" bar in @../../../CONVENTIONS.md.

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub(crate) fn encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let triple = u32::from(chunk.first().copied().unwrap_or(0)) << 16
            | u32::from(chunk.get(1).copied().unwrap_or(0)) << 8
            | u32::from(chunk.get(2).copied().unwrap_or(0));
        for (index, shift) in [(0_usize, 18_u32), (1, 12), (2, 6), (3, 0)] {
            if index <= chunk.len() {
                let sextet = usize::try_from((triple >> shift) & 0x3F).unwrap_or(0);
                out.push(char::from(ALPHABET[sextet]));
            } else {
                out.push('=');
            }
        }
    }
    out
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::encode;

    /// The RFC 4648 section 4 value of one character, by range.
    fn sextet(character: u8) -> Option<u32> {
        let value = match character {
            b'A'..=b'Z' => character - b'A',
            b'a'..=b'z' => character - b'a' + 26,
            b'0'..=b'9' => character - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        Some(u32::from(value))
    }

    fn check(input: &[u8]) {
        let encoded = encode(input);
        assert_eq!(
            encoded.len(),
            4 * input.len().div_ceil(3),
            "{input:?} {encoded}"
        );
        let padding = [0, 2, 1][input.len() % 3];
        let (body, tail) = encoded.as_bytes().split_at(encoded.len() - padding);
        assert!(tail.iter().all(|&c| c == b'='), "{input:?} {encoded}");

        let (mut bits, mut held) = (0_u32, 0_u32);
        let mut decoded = Vec::with_capacity(input.len());
        for &character in body {
            let value = sextet(character);
            assert!(value.is_some(), "{input:?} {encoded}");
            bits = (bits << 6 | value.unwrap_or_default()) & 0x3FFF;
            held += 6;
            if held >= 8 {
                held -= 8;
                decoded.push((bits >> held).to_le_bytes()[0]);
            }
        }
        assert_eq!(decoded, input, "{encoded}");
        assert_eq!(bits & ((1 << held) - 1), 0, "{input:?} {encoded}");
    }

    #[test]
    fn every_short_input_decodes_back() {
        // The RFC 4648 section 10 inputs and the values one upload names.
        for input in ["foo", "foob", "fooba", "foobar", "media", "u1/p1.bin"] {
            check(input.as_bytes());
        }

        check(&[]);
        for first in 0..=u8::MAX {
            check(&[first]);
            for second in 0..=u8::MAX {
                check(&[first, second]);
                check(&[first, second, 0xA5]);
                check(&[0xA5, first, second]);
            }
        }

        let alphabet_edges = [0x00, 0xFF, 0x3E, 0x3F, 0xFB];
        let mut inputs = vec![Vec::new()];
        for length in 1..=6 {
            inputs = inputs
                .iter()
                .flat_map(|prefix: &Vec<u8>| {
                    alphabet_edges.map(|byte| [prefix.as_slice(), &[byte]].concat())
                })
                .collect();
            if length >= 4 {
                for input in &inputs {
                    check(input);
                }
            }
        }
    }
}
