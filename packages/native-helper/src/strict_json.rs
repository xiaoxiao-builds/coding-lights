use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};
use std::{fmt, io};

pub fn json(bytes: &[u8]) -> io::Result<Value> {
    let mut decoder = serde_json::Deserializer::from_slice(bytes);
    let value = ExactJson.deserialize(&mut decoder)?;
    decoder.end()?;
    if value.is_object() { Ok(value) } else { Err(io::ErrorKind::InvalidData.into()) }
}

struct ExactJson;

impl<'de> DeserializeSeed<'de> for ExactJson {
    type Value = Value;

    fn deserialize<D: de::Deserializer<'de>>(self, decoder: D) -> Result<Value, D::Error> {
        decoder.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for ExactJson {
    type Value = Value;

    fn expecting(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str("JSON with unique object keys")
    }

    fn visit_bool<E: de::Error>(self, value: bool) -> Result<Value, E> { Ok(value.into()) }
    fn visit_i64<E: de::Error>(self, value: i64) -> Result<Value, E> { Ok(value.into()) }
    fn visit_u64<E: de::Error>(self, value: u64) -> Result<Value, E> { Ok(value.into()) }
    fn visit_f64<E: de::Error>(self, value: f64) -> Result<Value, E> { Ok(value.into()) }
    fn visit_str<E: de::Error>(self, value: &str) -> Result<Value, E> { Ok(value.into()) }
    fn visit_unit<E: de::Error>(self) -> Result<Value, E> { Ok(Value::Null) }

    fn visit_seq<A: SeqAccess<'de>>(self, mut sequence: A) -> Result<Value, A::Error> {
        let mut values = Vec::new();
        while let Some(value) = sequence.next_element_seed(ExactJson)? {
            values.push(value);
        }
        Ok(Value::Array(values))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut object: A) -> Result<Value, A::Error> {
        let mut values = Map::new();
        while let Some(key) = object.next_key::<String>()? {
            if values.contains_key(&key) {
                return Err(de::Error::custom("duplicate object key"));
            }
            values.insert(key, object.next_value_seed(ExactJson)?);
        }
        Ok(Value::Object(values))
    }
}
