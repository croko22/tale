//! Criterion benchmarks for BLAKE3 content hashing.

use std::hint::black_box;

use criterion::{BenchmarkId, Criterion, Throughput};
use tale_lib::hash::{hash_bytes, hash_file};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Prepare disk inputs before Criterion starts any timed iteration.
    let directory = tempfile::tempdir()?;
    let sizes = [
        4 * 1024,
        5 * 1024 * 1024,
        16 * 1024 * 1024,
        64 * 1024 * 1024,
    ];
    let mut fixtures = Vec::new();
    for size in sizes {
        let bytes: Vec<u8> = (0_u8..=250).cycle().take(size).collect();
        let path = directory.path().join(format!("{size}.bin"));
        std::fs::write(&path, &bytes)?;
        assert_eq!(hash_file(&path)?, hash_bytes(&bytes));
        fixtures.push((path, u64::try_from(size)?));
    }

    let mut c = Criterion::default().configure_from_args();
    let data = vec![0_u8; 5 * 1024 * 1024];
    c.bench_function("blake3/5MiB", |b| {
        b.iter(|| black_box(hash_bytes(black_box(&data))));
    });

    let mut group = c.benchmark_group("hash_file");
    for (path, size) in &fixtures {
        group.throughput(Throughput::Bytes(*size));
        group.bench_with_input(BenchmarkId::from_parameter(size), path, |b, path| {
            b.iter(|| {
                let result = hash_file(black_box(path));
                assert!(result.is_ok(), "hash fixture must remain readable");
                black_box(result)
            });
        });
    }
    group.finish();
    c.final_summary();
    Ok(())
}
