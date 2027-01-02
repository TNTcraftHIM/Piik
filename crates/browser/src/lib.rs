use serde::Serialize;
use wasm_bindgen::prelude::*;

#[cfg(not(feature = "writer"))]
mod participant;
#[cfg(feature = "writer")]
mod writer;

fn error(message: &str) -> JsValue {
    JsValue::from_str(message)
}
fn parse<T: serde::de::DeserializeOwned>(value: &str) -> Result<T, JsValue> {
    serde_json::from_str(value).map_err(|_| error("invalid_request"))
}
fn encode(value: &impl Serialize) -> Result<String, JsValue> {
    serde_json::to_string(value).map_err(|_| error("invalid_response"))
}
