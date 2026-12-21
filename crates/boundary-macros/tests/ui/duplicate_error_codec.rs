use boundary_macros::Interaction;

#[derive(Interaction)]
#[interaction(id = "one", output = (), error = (), error_codec = (), error_codec = ())]
struct DuplicateErrorCodec;

fn main() {}
