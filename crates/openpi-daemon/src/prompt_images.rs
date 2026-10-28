//! Parsing the `images` field of a `prompt` / `steer` command.
//!
//! The desktop sends image attachments as `ImageContent`
//! (`{type:"image", data:<base64>, mimeType:"image/png"}`, `web/types.ts`), but
//! the daemon used to read only `message` — so every attached image was dropped
//! without a word and the user ended up asking about a screenshot the model had
//! never seen (gap D1b in `docs/backend-abstraction-gaps.md`).
//!
//! The parser lives here as a pure function for the same reason
//! `agent_backend::status_for` does: the tolerance rules are the interesting
//! part, and they must be testable without a live supervisor.

use openpi_engine::backend::TurnImage;
use serde_json::Value;

/// Providers charge for every image and the socket frame has to hold them, so
/// one turn may not carry an unbounded pile.
pub const MAX_IMAGES_PER_TURN: usize = 8;

/// ~6 MB per image once base64 is decoded. Guards against a rogue client
/// pinning the daemon's memory with a single huge frame.
pub const MAX_IMAGE_BASE64_BYTES: usize = 8 * 1024 * 1024;

/// Reads whatever shape a client sent, and keeps only what a provider can use.
///
/// Accepts the shapes seen in the wild:
/// * `{type:"image", data, mimeType}` — desktop `ImageContent`
/// * `{type:"image", source:{type:"base64", media_type, data}}` — agent-SDK / pi
/// * `{dataBase64, mediaType}` — internal callers
///
/// A `data:<mime>;base64,<payload>` prefix is stripped (and its mime honoured),
/// non-image media types are skipped, and anything empty, oversized or beyond
/// [`MAX_IMAGES_PER_TURN`] is ignored rather than failing the whole turn: the
/// text part is still deliverable, and losing the prompt would be worse.
pub fn parse_images(raw: Option<&Value>) -> Vec<TurnImage> {
    let Some(items) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        if out.len() >= MAX_IMAGES_PER_TURN {
            break;
        }
        if let Some(image) = parse_one(item) {
            out.push(image);
        }
    }
    out
}

fn parse_one(item: &Value) -> Option<TurnImage> {
    if item.get("type").and_then(Value::as_str) == Some("document") {
        return None;
    }
    let source = item.get("source").filter(|s| s.is_object());
    let data = ["data", "dataBase64", "base64"]
        .iter()
        .find_map(|key| item.get(*key).and_then(Value::as_str))
        .or_else(|| source.and_then(|s| s.get("data")).and_then(Value::as_str))?;
    let declared_mime = ["mimeType", "mediaType", "media_type"]
        .iter()
        .find_map(|key| item.get(*key).and_then(Value::as_str))
        .or_else(|| {
            source
                .and_then(|s| s.get("media_type").or_else(|| s.get("mediaType")))
                .and_then(Value::as_str)
        });

    // A data URL carries its own mime, and clients that render `<img src>` build
    // exactly one, so honour it over (or in place of) the declared field.
    let (mime, payload) = match data.strip_prefix("data:") {
        Some(rest) => match rest.split_once(";base64,") {
            Some((mime, payload)) => (mime.to_string(), payload),
            // Some other data URL encoding — not something a provider accepts.
            None => return None,
        },
        None => (declared_mime.unwrap_or("image/png").to_string(), data),
    };

    if payload.is_empty() || payload.len() > MAX_IMAGE_BASE64_BYTES {
        return None;
    }
    if !mime.starts_with("image/") {
        return None;
    }
    Some(TurnImage {
        media_type: mime,
        data_base64: payload.to_string(),
    })
}


#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_the_desktop_image_content_shape() {
        let raw = json!([{ "type": "image", "data": "QUJD", "mimeType": "image/webp" }]);
        let images = parse_images(Some(&raw));
        assert_eq!(images.len(), 1);
        assert_eq!(images[0].media_type, "image/webp");
        assert_eq!(images[0].data_base64, "QUJD");
        assert_eq!(images[0].data_url(), "data:image/webp;base64,QUJD");
    }

    #[test]
    fn strips_a_data_url_prefix_and_trusts_its_mime() {
        let raw = json!([{
            "type": "image",
            "data": "data:image/jpeg;base64,QUJD",
            "mimeType": "image/png"
        }]);
        let images = parse_images(Some(&raw));
        assert_eq!(images[0].media_type, "image/jpeg");
        assert_eq!(images[0].data_base64, "QUJD");
    }

    #[test]
    fn reads_the_agent_sdk_source_shape() {
        let raw = json!([{
            "type": "image",
            "source": { "type": "base64", "media_type": "image/gif", "data": "QUJD" }
        }]);
        let images = parse_images(Some(&raw));
        assert_eq!(images[0].media_type, "image/gif");
        assert_eq!(images[0].data_base64, "QUJD");
    }

    #[test]
    fn missing_mime_defaults_to_png_instead_of_failing() {
        let raw = json!([{ "data": "QUJD" }]);
        assert_eq!(parse_images(Some(&raw))[0].media_type, "image/png");
    }

    #[test]
    fn skips_documents_non_images_and_junk_entries() {
        let raw = json!([
            { "type": "document", "data": "QUJD", "mimeType": "image/png" },
            { "type": "image", "data": "QUJD", "mimeType": "application/pdf" },
            { "type": "image" },
            { "type": "image", "data": "", "mimeType": "image/png" },
            { "type": "image", "data": "data:text/plain,hello" },
            "not-an-object",
            { "type": "image", "data": "QUJD", "mimeType": "image/png" }
        ]);
        let images = parse_images(Some(&raw));
        assert_eq!(images.len(), 1, "{images:?}");
        assert_eq!(images[0].data_base64, "QUJD");
    }

    #[test]
    fn absent_or_non_array_field_is_no_images() {
        assert!(parse_images(None).is_empty());
        assert!(parse_images(Some(&json!(null))).is_empty());
        assert!(parse_images(Some(&json!("QUJD"))).is_empty());
        assert!(parse_images(Some(&json!({ "data": "QUJD" }))).is_empty());
    }

    #[test]
    fn caps_the_count_and_the_size() {
        let many = json!(vec![json!({ "data": "QUJD", "mimeType": "image/png" }); 20]);
        assert_eq!(parse_images(Some(&many)).len(), MAX_IMAGES_PER_TURN);

        let huge = json!([{
            "data": "A".repeat(MAX_IMAGE_BASE64_BYTES + 1),
            "mimeType": "image/png"
        }]);
        assert!(parse_images(Some(&huge)).is_empty());
    }

    #[test]
    fn keeps_attachment_order() {
        let raw = json!([
            { "data": "AAA", "mimeType": "image/png" },
            { "data": "BBB", "mimeType": "image/jpeg" }
        ]);
        let images = parse_images(Some(&raw));
        assert_eq!(
            images
                .iter()
                .map(|i| i.data_base64.as_str())
                .collect::<Vec<_>>(),
            vec!["AAA", "BBB"]
        );
    }
}
