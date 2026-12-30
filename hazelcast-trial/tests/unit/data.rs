use super::*;

#[test]
fn java_murmur_vectors_from_python_client() -> Result<()> {
    for (input, hash, partition) in [
        (&b"00000000key-1"[..], 1_228_513_025, 107),
        (b"00000000key-4", -914_632_498, 181),
        (b"00000000", -1_585_187_909, 238),
        (b"00000000a", -1_686_100_800, 46),
        (b"00000000ab", 312_914_265, 50),
        (b"00000000abc", -2_068_121_803, 208),
        (b"00000000abcd", -973_615_161, 236),
    ] {
        let mut data = input.to_vec();
        data[..4].fill(0);
        assert_eq!(murmur3(&input[8..]), hash);
        assert_eq!(Data::from_bytes(data)?.partition(271), partition);
    }
    let explicit = Data::from_bytes([i32::MIN.to_be_bytes(), [0; 4]].concat())?;
    assert_eq!(explicit.partition_hash(), i32::MIN);
    assert_eq!(explicit.partition(271), 0);
    Ok(())
}

#[test]
fn default_big_endian_serializer_vectors() -> Result<()> {
    for (value, type_id, payload) in [
        (
            Value::String("aé🦀".into()),
            STRING,
            &b"\0\0\0\x07a\xc3\xa9\xf0\x9f\xa6\x80"[..],
        ),
        (Value::I32(-2), INTEGER, b"\xff\xff\xff\xfe"),
        (
            Value::I64(0x1_0203_0405),
            LONG,
            b"\0\0\0\x01\x02\x03\x04\x05",
        ),
        (Value::Double(-12.5), DOUBLE, b"\xc0\x29\0\0\0\0\0\0"),
        (Value::Boolean(true), BOOLEAN, b"\x01"),
        (Value::Boolean(false), BOOLEAN, b"\0"),
        (Value::Json("{}".into()), JSON, b"\0\0\0\x02{}"),
        (Value::String(String::new()), STRING, b"\0\0\0\0"),
    ] {
        let expected = [&[0; 4][..], &type_id.to_be_bytes(), payload].concat();
        assert_eq!(value.encode()?.as_bytes(), expected);
        assert_eq!(Data::from_bytes(expected)?.decode()?, Decoded::Known(value));
    }
    assert_eq!(
        Value::Double(-0.0).encode()?.as_bytes()[8..],
        (-0.0f64).to_be_bytes()
    );
    Ok(())
}

#[test]
fn malformed_and_opaque_data() -> Result<()> {
    for size in 0..8 {
        assert!(Data::from_bytes(vec![0; size]).is_err());
    }
    for (id, body) in [
        (STRING, &b"\0\0\0\x05abc"[..]),
        (STRING, b"\0\0\0\x01\xff"),
        (JSON, b"\xff\xff\xff\xff"),
        (BOOLEAN, b"\x02"),
        (DOUBLE, b"\0\0\0\0"),
        (INTEGER, b""),
        (LONG, &[0; 9]),
    ] {
        let data = Data::from_bytes([&[0; 4][..], &id.to_be_bytes(), body].concat())?;
        assert!(data.decode().is_err());
    }
    for id in [-1i32, -55, -100, 42] {
        let original = [&12i32.to_be_bytes()[..], &id.to_be_bytes(), b"\xff\0\x0d"].concat();
        let data = Data::from_bytes(original.clone())?;
        assert_eq!(data.partition_hash(), 12);
        assert_eq!(
            data.decode()?,
            Decoded::Opaque {
                type_id: id,
                bytes: &original
            }
        );
    }
    Ok(())
}
