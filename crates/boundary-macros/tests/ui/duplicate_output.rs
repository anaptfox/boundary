use boundary_macros::Interaction;

#[derive(Interaction)]
#[interaction(id = "one", output = (), output = ())]
struct DuplicateOutput;

fn main() {}
