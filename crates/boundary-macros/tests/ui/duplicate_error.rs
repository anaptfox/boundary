use boundary_macros::Interaction;

#[derive(Interaction)]
#[interaction(id = "one", output = (), error = (), error = ())]
struct DuplicateError;

fn main() {}
