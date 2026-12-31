import com.hazelcast.config.Config;
import com.hazelcast.config.JoinConfig;
import com.hazelcast.config.SerializerConfig;
import com.hazelcast.core.Hazelcast;
import com.hazelcast.core.HazelcastInstance;
import com.hazelcast.core.HazelcastJsonValue;
import com.hazelcast.map.IMap;
import com.hazelcast.nio.ObjectDataInput;
import com.hazelcast.nio.ObjectDataOutput;
import com.hazelcast.nio.serialization.Portable;
import com.hazelcast.nio.serialization.PortableReader;
import com.hazelcast.nio.serialization.PortableWriter;
import com.hazelcast.nio.serialization.StreamSerializer;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.Serializable;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashMap;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

@SuppressWarnings("deprecation")
public class Fixture {
    public record JavaValue(String text) implements Serializable {}
    public record CompactValue(int number, String text) {}
    public record CustomValue(int number) {}

    public static final class PortableValue implements Portable {
        private int number;
        PortableValue(int number) { this.number = number; }
        public int getFactoryId() { return 91; }
        public int getClassId() { return 1; }
        public void writePortable(PortableWriter writer) throws IOException {
            writer.writeInt("number", number);
        }
        public void readPortable(PortableReader reader) throws IOException {
            number = reader.readInt("number");
        }
        public String toString() { return "PortableValue[number=" + number + "]"; }
    }

    public static final class CustomCodec implements StreamSerializer<CustomValue> {
        public int getTypeId() { return 91; }
        public void write(ObjectDataOutput out, CustomValue value) throws IOException {
            out.writeInt(value.number());
        }
        public CustomValue read(ObjectDataInput in) throws IOException {
            return new CustomValue(in.readInt());
        }
    }

    public static void main(String[] args) throws Exception {
        if (args.length < 1 || args.length > 2) {
            throw new IllegalArgumentException("Usage: Fixture.java <port> [second-port]");
        }
        int[] ports = Arrays.stream(args).mapToInt(Integer::parseInt).toArray();
        if (Arrays.stream(ports).anyMatch(port -> port < 1 || port > 65535)
                || ports.length == 2 && ports[0] == ports[1]) {
            throw new IllegalArgumentException("Provide distinct fixed TCP ports");
        }
        String fixtureName = System.getenv().getOrDefault("HAZELCAST_FIXTURE_MAP",
                "cacheg-java-" + UUID.randomUUID());
        HazelcastInstance first = null;
        try {
            for (int port : ports) {
                HazelcastInstance member = Hazelcast.newHazelcastInstance(config(port, ports));
                if (first == null) {
                    first = member;
                }
            }
            seed(first.getMap(fixtureName));
            var values = first.getMap(fixtureName + "-values");
            values.set("raw", new byte[] { 0, -1, 13, 10 });
            values.set("byte", (byte)-128);
            values.set("short", (short)32767);
            values.set("float", 1.25f);
            values.set("char", 'é');
            values.set("big-integer", new java.math.BigInteger("-900719925474099312345"));
            values.set("big-decimal", new java.math.BigDecimal("0.12345678901234567890"));
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(60);
            while (first.getCluster().getMembers().size() != ports.length
                    || !first.getPartitionService().isClusterSafe()) {
                if (System.nanoTime() >= deadline) {
                    throw new IllegalStateException("Cluster did not reach the requested safe size");
                }
                Thread.sleep(100);
            }

            seedLarge(first.getMap(fixtureName + "-large"));

            System.out.println("READY " + fixtureName);
            BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
            String line;
            while ((line = input.readLine()) != null) {
                if (line.startsWith("verify ") && line.length() > 7) {
                    verify(first, line.substring(7));
                } else if (line.equals("stop-first") && ports.length == 2) {
                    first.getLifecycleService().shutdown();
                    System.out.println("STOPPED FIRST");
                }
            }
        } finally {
            Hazelcast.shutdownAll();
        }
    }

    private static Config config(int port, int[] ports) {
        Config config = new Config();
        config.setClassLoader(Fixture.class.getClassLoader());
        config.setClusterName("dev");
        config.setProperty("hazelcast.phone.home.enabled", "false");
        // Without this, Hazelcast listens on every network interface.
        config.setProperty("hazelcast.socket.bind.any", "false");
        config.setProperty("hazelcast.operation.thread.count", "2");
        config.setProperty("hazelcast.operation.generic.thread.count", "2");
        config.setProperty("hazelcast.io.input.thread.count", "1");
        config.setProperty("hazelcast.io.output.thread.count", "1");
        var network = config.getNetworkConfig().setPort(port).setPortAutoIncrement(false);
        network.setPublicAddress("127.0.0.1:" + port);
        network.getInterfaces().setEnabled(true).addInterface("127.0.0.1");
        JoinConfig join = network.getJoin();
        join.getMulticastConfig().setEnabled(false);
        join.getAutoDetectionConfig().setEnabled(false);
        if (ports.length > 1) {
            join.getTcpIpConfig().setEnabled(true);
            for (int memberPort : ports) {
                join.getTcpIpConfig().addMember("127.0.0.1:" + memberPort);
            }
        }
        config.getSerializationConfig().addPortableFactory(91, id -> id == 1 ? new PortableValue(0) : null);
        config.getSerializationConfig().addSerializerConfig(new SerializerConfig()
                .setTypeClass(CustomValue.class).setImplementation(new CustomCodec()));
        return config;
    }

    private static void seed(IMap<Object, Object> map) {
        map.set("string", "Java café 🦀");
        map.set("integer", -42);
        map.set("long", 4_294_967_301L);
        map.set("double", -12.5);
        map.set("boolean", true);
        map.set("json", new HazelcastJsonValue("{\"java\":true}"));
        map.set(new JavaValue("opaque-key"), new JavaValue("opaque-value"));
        map.set("compact", new CompactValue(17, "record"));
        map.set("portable", new PortableValue(71));
        map.set("custom", new CustomValue(91));
    }

    private static void seedLarge(IMap<Object, Object> map) {
        for (int start = 0; start < 12_000; start += 1_000) {
            var batch = new HashMap<Object, Object>();
            for (int n = start; n < start + 1_000; n++) {
                batch.put("large:" + n, n);
            }
            map.setAll(batch);
        }
        map.set("large:\0:\n:café", "binary-safe");
        map.set(new JavaValue("large-opaque"), new CustomValue(11));
    }

    private static void verify(HazelcastInstance member, String name) {
        IMap<Object, Object> map = member.getMap(name);
        for (var entry : map.entrySet()) {
            Object key = entry.getKey();
            Object value = map.get(key);
            if (value != null) {
                System.out.printf("VALUE\t%s\t%s\t%s\t%s\t%d%n", key.getClass().getSimpleName(),
                        escaped(key), value.getClass().getSimpleName(), escaped(value),
                        member.getPartitionService().getPartition(key).getPartitionId());
            }
        }
        System.out.println("VERIFIED " + name);
    }

    private static String escaped(Object object) {
        return object.toString().replace("\\", "\\\\").replace("\t", "\\t")
                .replace("\n", "\\n").replace("\r", "\\r");
    }
}
