use super::*;

fn frame(flags: u16, payload: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::from((6 + payload.len() as u32).to_le_bytes());
    bytes.extend(flags.to_le_bytes());
    bytes.extend(payload);
    bytes
}

#[tokio::test]
async fn request_wire_vector_and_nested_markers() -> Result<()> {
    let packet = Request::new(0x000b00, -1, vec![]).encode(42, &[])?;
    // Client.Ping: header size and flags, type, correlation id, partition.
    assert_eq!(
        packet,
        [
            22, 0, 0, 0, 0, 0xe0, 0, 0x0b, 0, 0, 42, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff
        ]
    );
    let packet = Request::new(0x010200, 12, 9i64.to_le_bytes().to_vec()).encode(
        17,
        &[
            (BEGIN, b""),
            (0, b"a"),
            (BEGIN, b""),
            (NULL, b""),
            (END, b""),
            (END, b""),
        ],
    )?;
    let mut read = Reader::default().message(&mut packet.as_slice()).await?;
    assert_eq!(int(&read.initial.bytes, 12)?, 12);
    assert_eq!(long(&read.initial.bytes, 16)?, 9);
    read.marker(BEGIN)?;
    assert_eq!(read.string()?, "a");
    read.skip_to_end()?;
    read.finish()
}

#[tokio::test]
async fn rejects_truncation_and_untrusted_bounds() -> Result<()> {
    let packet = Request::new(0x010200, 0, vec![]).encode(9, &[(0, b"abc")])?;
    for cut in 0..packet.len() {
        assert!(
            Reader::default()
                .message(&mut &packet[..cut])
                .await
                .is_err()
        );
    }
    for packet in [
        [5, 0, 0, 0, 0, 0],
        [0xff, 0xff, 0xff, 0xff, 0, 0],
        [6, 0, 0, 0, 0, 0x0c], // conflicting null and end
    ] {
        assert!(
            Reader::default()
                .message(&mut packet.as_slice())
                .await
                .is_err()
        );
    }
    let mut incomplete = Request::new(1, -1, vec![]).encode(1, &[(BEGIN, b"")])?;
    let mut read = Reader::default()
        .message(&mut incomplete.as_slice())
        .await?;
    read.marker(BEGIN)?;
    assert!(read.skip_to_end().is_err());
    incomplete.clear();
    assert!(field::<4>(&incomplete, usize::MAX).is_err());
    Ok(())
}

#[tokio::test]
async fn fragment_reassembly_handles_interleaved_messages() -> Result<()> {
    let mut stream = Vec::new();
    stream.extend(frame(BEGIN_FRAGMENT, &7i64.to_le_bytes()));
    stream.extend(frame(WHOLE | FINAL, b"initial"));
    stream.extend(frame(WHOLE | FINAL, b"interleaved"));
    stream.extend(frame(END_FRAGMENT, &7i64.to_le_bytes()));
    stream.extend(frame(FINAL, b"last"));
    let mut input = stream.as_slice();
    let mut reader = Reader::default();
    assert_eq!(
        reader.message(&mut input).await?.initial.bytes,
        b"interleaved"
    );
    let mut joined = reader.message(&mut input).await?;
    assert_eq!(joined.initial.bytes, b"initial");
    assert_eq!(joined.value()?, b"last");
    joined.finish()?;
    let final_fragment = [
        &frame(END_FRAGMENT, &8i64.to_le_bytes())[..],
        &frame(FINAL, b"x"),
    ]
    .concat();
    assert!(
        reader
            .message(&mut final_fragment.as_slice())
            .await
            .is_err()
    );
    Ok(())
}
