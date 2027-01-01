(component
  (type $host (instance
    (type $reply (result string (error string)))
    (export "images" (func (param "request" string) (result $reply)))))
  (import "boundary:guest/footprints@1.0.0" (instance $host (type $host)))
  (alias export $host "images" (func $images))
  (core module $libc
    (memory (export "memory") 1)
    (data (i32.const 0) "abcdefghijklmnop")
    (data (i32.const 32) "saw-ok")
    (data (i32.const 48) "caught-err")
    (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 2048))
  (core instance $libc (instantiate $libc))
  (core func $images (canon lower (func $images)
    (memory (core memory $libc "memory")) (realloc (core func $libc "realloc"))))
  (core module $guest
    (import "" "images" (func (param i32 i32 i32)))
    (import "libc" "memory" (memory 1))
    (func (export "run") (param i32 i32) (result i32)
      (call 0 (i32.const 0) (i32.const 16) (i32.const 512))
      (if (i32.eq (i32.load8_u (i32.const 512)) (i32.const 0))
        (then
          (i32.store8 (i32.const 600) (i32.const 0))
          (i32.store (i32.const 604) (i32.const 32))
          (i32.store (i32.const 608) (i32.const 6)))
        (else
          ;; Deliberately catch declared err and flatten into ok("caught-err").
          (i32.store8 (i32.const 600) (i32.const 0))
          (i32.store (i32.const 604) (i32.const 48))
          (i32.store (i32.const 608) (i32.const 10))))
      (i32.const 600)))
  (core instance $guest (instantiate $guest
    (with "" (instance (export "images" (func $images))))
    (with "libc" (instance $libc))))
  (type $reply (result string (error string)))
  (func (export "run") (param "input" string) (result $reply)
    (canon lift (core func $guest "run")
      (memory (core memory $libc "memory")) (realloc (core func $libc "realloc")))))
