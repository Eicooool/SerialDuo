use super::{ErrorPayload, Result};
use serde_json::Value;

// Shared subset used by the bundled configuration and MCP schemas.
pub fn validate(schema: &Value, value: &Value, field: &str) -> Result<()> {
    let invalid = |reason: &str| ErrorPayload::invalid(field, reason);
    let matches_type = |ty: &Value| match ty.as_str() {
        Some("string") => value.is_string(),
        Some("integer") => value.is_i64() || value.is_u64(),
        Some("number") => value.is_number(),
        Some("boolean") => value.is_boolean(),
        Some("array") => value.is_array(),
        Some("object") => value.is_object(),
        Some("null") => value.is_null(),
        _ => false,
    };
    if let Some(ty) = schema.get("type") {
        if !ty
            .as_array()
            .map_or_else(|| matches_type(ty), |a| a.iter().any(matches_type))
        {
            return Err(invalid(&format!("expected {ty}")));
        }
    }
    if schema.get("const").is_some_and(|c| c != value)
        || schema["enum"].as_array().is_some_and(|a| {
            !a.iter()
                .any(|c| c == value || value.is_number() && c.as_f64() == value.as_f64())
        })
    {
        return Err(invalid("unsupported value"));
    }
    if let Some(n) = value.as_f64() {
        if schema["minimum"].as_f64().is_some_and(|m| n < m)
            || schema["maximum"].as_f64().is_some_and(|m| n > m)
        {
            return Err(invalid("outside permitted range"));
        }
    }
    if let Some(s) = value.as_str() {
        let n = s.chars().count() as u64;
        if schema["minLength"].as_u64().is_some_and(|m| n < m)
            || schema["maxLength"].as_u64().is_some_and(|m| n > m)
        {
            return Err(invalid("invalid length"));
        }
        if let Some(pattern) = schema["pattern"].as_str() {
            if !regex::Regex::new(pattern)
                .map_err(|_| invalid("invalid schema pattern"))?
                .is_match(s)
            {
                return Err(invalid("invalid format"));
            }
        }
    }
    if let Some(items) = value.as_array() {
        let n = items.len() as u64;
        if schema["maxItems"].as_u64().is_some_and(|m| n > m)
            || schema["minItems"].as_u64().is_some_and(|m| n < m)
        {
            return Err(invalid("invalid item count"));
        }
        if let Some(item) = schema.get("items") {
            for v in items {
                validate(item, v, field)?;
            }
        }
    }
    if let Some(fields) = value.as_object() {
        for k in schema["required"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if !fields.contains_key(k) {
                return Err(ErrorPayload::invalid(k, "required"));
            }
        }
        for (k, v) in fields {
            if let Some(p) = schema["properties"].get(k) {
                validate(p, v, k)?;
            } else if schema["additionalProperties"] == false {
                return Err(ErrorPayload::invalid(k, "unknown field"));
            }
        }
    }
    if schema["anyOf"]
        .as_array()
        .is_some_and(|a| !a.iter().any(|s| validate(s, value, field).is_ok()))
    {
        return Err(invalid("missing or incompatible arguments"));
    }
    Ok(())
}
