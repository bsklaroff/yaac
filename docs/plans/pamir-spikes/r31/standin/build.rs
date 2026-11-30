fn main() {
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap());
    tonic_prost_build::configure()
        .file_descriptor_set_path(out.join("pamir_descriptor.bin"))
        .compile_protos(&["../proto/pamir.proto"], &["../proto"])
        .unwrap();
}
