(component
  (core module $libc
    (memory (export "memory") 1)
    (data (i32.const 0) "grew")
    (data (i32.const 16) "domain-error")
    (data (i32.const 32) "ok")
    (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 2048))
  (core instance $libc (instantiate $libc))
  (core module $guest
    (import "libc" "memory" (memory 1))
    (global $count (mut i32) (i32.const 0))
    (func (export "run") (param $ptr i32) (param $len i32) (result i32)
      (local $cmd i32)
      (if (i32.gt_u (local.get $len) (i32.const 0))
        (then (local.set $cmd (i32.load8_u (local.get $ptr)))))
      ;; 'c' (99): increment persistent counter and return ok("<digit>")
      (if (i32.eq (local.get $cmd) (i32.const 99))
        (then
          (global.set $count (i32.add (global.get $count) (i32.const 1)))
          (i32.store8 (i32.const 64) (i32.add (i32.const 48) (global.get $count)))
          (i32.store8 (i32.const 512) (i32.const 0))
          (i32.store (i32.const 516) (i32.const 64))
          (i32.store (i32.const 520) (i32.const 1))
          (return (i32.const 512))))
      ;; 'l' (108): infinite loop to prove call fuel bound
      (if (i32.eq (local.get $cmd) (i32.const 108))
        (then
          (loop $spin
            (br $spin))))
      ;; 'm' (109): attempt 4 MiB memory growth (64 pages); trap if denied
      (if (i32.eq (local.get $cmd) (i32.const 109))
        (then
          (if (i32.eq (memory.grow (i32.const 64)) (i32.const -1))
            (then (unreachable)))
          (i32.store8 (i32.const 512) (i32.const 0))
          (i32.store (i32.const 516) (i32.const 0))
          (i32.store (i32.const 520) (i32.const 4))
          (return (i32.const 512))))
      ;; 'e' (101): return declared error err("domain-error")
      (if (i32.eq (local.get $cmd) (i32.const 101))
        (then
          (i32.store8 (i32.const 512) (i32.const 1))
          (i32.store (i32.const 516) (i32.const 16))
          (i32.store (i32.const 520) (i32.const 12))
          (return (i32.const 512))))
      ;; 't' (116): explicit trap
      (if (i32.eq (local.get $cmd) (i32.const 116))
        (then (unreachable)))
      ;; default: ok("ok")
      (i32.store8 (i32.const 512) (i32.const 0))
      (i32.store (i32.const 516) (i32.const 32))
      (i32.store (i32.const 520) (i32.const 2))
      (i32.const 512)))
  (core instance $guest (instantiate $guest
    (with "libc" (instance $libc))))
  (type $reply (result string (error string)))
  (func (export "run") (param "input" string) (result $reply)
    (canon lift (core func $guest "run")
      (memory (core memory $libc "memory")) (realloc (core func $libc "realloc")))))
