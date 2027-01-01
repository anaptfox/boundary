(component
  (core module $libc
    (memory (export "memory") 1)
    (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 2048))
  (core instance $libc (instantiate $libc))
  (core module $guest
    (import "libc" "memory" (memory 1))
    (func $start
      (loop $spin
        (br $spin)))
    (start $start)
    (func (export "run") (param i32 i32) (result i32)
      (i32.const 512)))
  (core instance $guest (instantiate $guest
    (with "libc" (instance $libc))))
  (type $reply (result string (error string)))
  (func (export "run") (param "input" string) (result $reply)
    (canon lift (core func $guest "run")
      (memory (core memory $libc "memory")) (realloc (core func $libc "realloc")))))
