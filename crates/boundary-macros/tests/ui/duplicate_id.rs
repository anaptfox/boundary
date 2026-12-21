use boundary_macros::Interaction;

#[derive(Interaction)]
#[interaction(id = "one", id = "two", output = ())]
struct DuplicateId;

fn main() {}
