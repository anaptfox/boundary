use boundary_macros::Interaction;

#[derive(Interaction)]
#[interaction(id = "one", output = (), no_input, no_input)]
struct DuplicateNoInput;

fn main() {}
