use super::*;
use tokio::{io::AsyncReadExt, net::TcpListener};

async fn reply(
    socket: &mut TcpStream,
    kind: i32,
    correlation: i64,
    extra: &[u8],
    fields: &[(u16, &[u8])],
) -> Result<()> {
    let mut initial = Vec::from(kind.to_le_bytes());
    initial.extend(correlation.to_le_bytes());
    initial.push(0);
    initial.extend(extra);
    let frames = std::iter::once((0xc000u16, initial.as_slice())).chain(fields.iter().copied());
    for (index, (mut flags, bytes)) in frames.enumerate() {
        if index == fields.len() {
            flags |= 0x2000;
        }
        socket
            .write_all(&((bytes.len() as u32 + 6).to_le_bytes()))
            .await?;
        socket.write_all(&flags.to_le_bytes()).await?;
        socket.write_all(bytes).await?;
    }
    Ok(())
}

async fn command(socket: &mut TcpStream, expected: i32, partition: i32) -> Result<i64> {
    let msg = Reader::default().message(socket).await?;
    assert_eq!(int(&msg.initial.bytes, 0)?, expected);
    assert_eq!(int(&msg.initial.bytes, 12)?, partition);
    long(&msg.initial.bytes, 4)
}

async fn handshake(socket: &mut TcpStream) -> Result<()> {
    let mut preamble = [0; 3];
    socket.read_exact(&mut preamble).await?;
    assert_eq!(&preamble, b"CP2");
    let correlation = command(socket, AUTHENTICATE, ANY_MEMBER).await?;
    let mut fields = vec![0; 41];
    fields[1..18].copy_from_slice(&[0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    fields[18] = 1;
    fields[19..23].copy_from_slice(&1i32.to_le_bytes());
    reply(
        socket,
        AUTHENTICATE + 1,
        correlation,
        &fields,
        &[(NULL, b""), (0, b"fixture")],
    )
    .await?;
    let correlation = command(socket, CLUSTER_VIEW, ANY_MEMBER).await?;
    reply(socket, CLUSTER_VIEW + 1, correlation, &[], &[]).await
}

#[tokio::test]
async fn retries_explicit_wrong_target_and_displays_other_errors() -> Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await?;
        handshake(&mut socket).await?;
        let original = command(&mut socket, MAP_DELETE, 0).await?;
        reply(
            &mut socket,
            0,
            original,
            &[],
            &[
                (BEGIN, b""),
                (BEGIN, b""),
                (0, &62i32.to_le_bytes()),
                (0, b"WrongTargetException"),
                (0, b"partition moved"),
                (BEGIN, b""),
                (END, b""),
                (END, b""),
                (END, b""),
            ],
        )
        .await?;
        let retry = command(&mut socket, MAP_DELETE, 0).await?;
        assert_ne!(retry, original);
        reply(&mut socket, MAP_DELETE + 1, retry, &[], &[]).await?;
        let ping = command(&mut socket, PING, ANY_MEMBER).await?;
        reply(
            &mut socket,
            0,
            ping,
            &[],
            &[
                (BEGIN, b""),
                (BEGIN, b""),
                (0, &21i32.to_le_bytes()),
                (0, b"ExampleException"),
                (NULL, b""),
                (BEGIN, b""),
                (END, b""),
                (END, b""),
                (END, b""),
            ],
        )
        .await
    });
    let mut client = Client::connect(addr, "dev").await?;
    client.delete("map", &Value::I32(0).encode()?).await?;
    let error = client.ping().await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "Hazelcast server error: ExampleException (21)"
    );
    server.await.unwrap()?;
    Ok(())
}

#[tokio::test]
async fn times_out_and_discards_an_incomplete_exchange() -> Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await?;
        handshake(&mut socket).await?;
        command(&mut socket, PING, ANY_MEMBER).await?;
        socket.write_all(&[14, 0, 0]).await?;
        assert_eq!(socket.read(&mut [0; 1]).await?, 0);
        Result::Ok(())
    });
    let mut client = Client::connect(addr, "dev").await?;
    client.deadline = Duration::from_millis(50);
    assert!(matches!(
        client.ping().await,
        Err(Error::Timeout("request"))
    ));
    assert!(matches!(client.ping().await, Err(Error::Disconnected)));
    server.await.unwrap()
}

#[tokio::test]
async fn pages_preserve_server_bucket_overflow() -> Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let keys = [Value::I32(1).encode()?, Value::I32(2).encode()?];
    let sent = keys.clone();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await?;
        handshake(&mut socket).await?;
        let request = Reader::default().message(&mut socket).await?;
        assert_eq!(int(&request.initial.bytes, 0)?, MAP_FETCH_KEYS);
        assert_eq!(int(&request.initial.bytes, 12)?, 0);
        assert_eq!(int(&request.initial.bytes, 16)?, 1);
        let correlation = long(&request.initial.bytes, 4)?;
        let pointer = [(-1i32).to_le_bytes(), 16i32.to_le_bytes()].concat();
        reply(
            &mut socket,
            MAP_FETCH_KEYS + 1,
            correlation,
            &[],
            &[
                (0, &pointer),
                (BEGIN, b""),
                (0, sent[0].as_bytes()),
                (0, sent[1].as_bytes()),
                (END, b""),
            ],
        )
        .await
    });
    let mut client = Client::connect(addr, "dev").await?;
    let mut cursor = client.key_cursor("map");
    let first = client.keys_page(&mut cursor, 1).await?;
    assert_eq!(first.keys, keys[..1]);
    assert!(first.has_more);
    let second = client.keys_page(&mut cursor, 1).await?;
    assert_eq!(second.keys, keys[1..]);
    assert!(!second.has_more);
    server.await.unwrap()
}
