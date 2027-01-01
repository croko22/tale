//! End-to-end document parsing plus the library read-use-case overhead.

mod support;

use std::hint::black_box;

use criterion::{BenchmarkId, Criterion, Throughput};
use tale_lib::library::read_from_library;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let fixtures = support::Documents::new()?;
    // Validate the imported documents before timing. Import, hashing and DB
    // migrations are deliberately not part of the read measurement.
    for (id, _, _) in fixtures.books {
        assert_eq!(read_from_library(&fixtures.database, id)?.chapters.len(), 8);
    }

    let mut c = Criterion::default().configure_from_args();
    let mut group = c.benchmark_group("document_read_with_library_lookup");
    for (id, label, bytes) in fixtures.books {
        group.throughput(Throughput::Bytes(bytes));
        group.bench_function(BenchmarkId::new(label, bytes), |b| {
            b.iter(|| {
                let content = read_from_library(black_box(&fixtures.database), black_box(id));
                assert!(content.is_ok(), "document fixture must remain readable");
                black_box(content)
            });
        });
    }
    group.finish();
    c.final_summary();
    Ok(())
}
