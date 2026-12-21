// N-API binding for tsnet-node.
// SPDX-License-Identifier: BSD-3-Clause
//
// This file is compiled by cgo into the same shared library as the Go code, so
// the one file the platform package ships (libtailscale.so / .dylib) is both
// the libtailscale C library and a Node-API addon (napi_register_module_v1).
// Node loads it with process.dlopen; nothing else is needed at runtime.
//
// The napi_* symbols are left undefined at link time and resolved from the
// node binary when it loads the file (see scripts/build-go.mjs for the flags).
//
// Blocking calls (up, dial, listenTLS, accept, whois) run as napi async work on
// the libuv threadpool and return Promises; everything else is synchronous.

#define NAPI_VERSION 8
#include <node_api.h>

#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include "_cgo_export.h"

#define ERRLEN 1024

#define CHECK(env, call)                                   \
  do {                                                     \
    if ((call) != napi_ok) {                               \
      throw_last_error(env);                               \
      return NULL;                                         \
    }                                                      \
  } while (0)

static void throw_last_error(napi_env env) {
  bool pending = false;
  napi_is_exception_pending(env, &pending);
  if (pending) return;
  const napi_extended_error_info* info = NULL;
  napi_get_last_error_info(env, &info);
  napi_throw_error(env, NULL, info && info->error_message ? info->error_message : "tsnet-node: N-API call failed");
}

// ---------------------------------------------------------------------------
// Argument helpers. Each returns false with a JS exception pending on error.

static bool get_args(napi_env env, napi_callback_info info, size_t want, napi_value* argv) {
  size_t argc = want;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok) {
    throw_last_error(env);
    return false;
  }
  if (argc < want) {
    napi_throw_type_error(env, NULL, "tsnet-node: not enough arguments");
    return false;
  }
  return true;
}

static bool get_int(napi_env env, napi_value v, int* out) {
  int32_t n;
  if (napi_get_value_int32(env, v, &n) != napi_ok) {
    napi_throw_type_error(env, NULL, "tsnet-node: expected a number");
    return false;
  }
  *out = n;
  return true;
}

static bool get_i64(napi_env env, napi_value v, long long* out) {
  int64_t n;
  if (napi_get_value_int64(env, v, &n) != napi_ok) {
    napi_throw_type_error(env, NULL, "tsnet-node: expected a number");
    return false;
  }
  *out = n;
  return true;
}

// Copies a JS string into a new malloc'd UTF-8 C string. Free with free().
static bool get_str(napi_env env, napi_value v, char** out) {
  size_t len = 0;
  if (napi_get_value_string_utf8(env, v, NULL, 0, &len) != napi_ok) {
    napi_throw_type_error(env, NULL, "tsnet-node: expected a string");
    return false;
  }
  char* s = malloc(len + 1);
  if (!s) {
    napi_throw_error(env, NULL, "tsnet-node: out of memory");
    return false;
  }
  napi_get_value_string_utf8(env, v, s, len + 1, &len);
  *out = s;
  return true;
}

static napi_value make_int(napi_env env, int n) {
  napi_value v;
  CHECK(env, napi_create_int32(env, n, &v));
  return v;
}

static napi_value make_str(napi_env env, const char* s) {
  napi_value v;
  CHECK(env, napi_create_string_utf8(env, s, NAPI_AUTO_LENGTH, &v));
  return v;
}

// ---------------------------------------------------------------------------
// Synchronous calls.

static napi_value js_new(napi_env env, napi_callback_info info) {
  return make_int(env, TsnetNewServer());
}

// (sd) -> rc
#define SD_FN(name, call)                                          \
  static napi_value name(napi_env env, napi_callback_info info) {  \
    napi_value argv[1];                                            \
    int sd;                                                        \
    if (!get_args(env, info, 1, argv) || !get_int(env, argv[0], &sd)) return NULL; \
    return make_int(env, call(sd));                                \
  }

// (sd, string) -> rc
#define SD_STR_FN(name, call)                                      \
  static napi_value name(napi_env env, napi_callback_info info) {  \
    napi_value argv[2];                                            \
    int sd;                                                        \
    char* s;                                                       \
    if (!get_args(env, info, 2, argv) || !get_int(env, argv[0], &sd) || !get_str(env, argv[1], &s)) return NULL; \
    int rc = call(sd, s);                                          \
    free(s);                                                       \
    return make_int(env, rc);                                      \
  }

// (sd, int) -> rc
#define SD_INT_FN(name, call)                                      \
  static napi_value name(napi_env env, napi_callback_info info) {  \
    napi_value argv[2];                                            \
    int sd, n;                                                     \
    if (!get_args(env, info, 2, argv) || !get_int(env, argv[0], &sd) || !get_int(env, argv[1], &n)) return NULL; \
    return make_int(env, call(sd, n));                             \
  }

SD_FN(js_close, TsnetClose)
SD_STR_FN(js_set_dir, TsnetSetDir)
SD_STR_FN(js_set_hostname, TsnetSetHostname)
SD_STR_FN(js_set_authkey, TsnetSetAuthKey)
SD_STR_FN(js_set_control_url, TsnetSetControlURL)
SD_STR_FN(js_set_advertise_tags, TsnetSetAdvertiseTags)
SD_INT_FN(js_set_ephemeral, TsnetSetEphemeral)
SD_INT_FN(js_set_logfd, TsnetSetLogFD)

// (sd) -> the server's last error message
static napi_value js_errmsg(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  int sd;
  if (!get_args(env, info, 1, argv) || !get_int(env, argv[0], &sd)) return NULL;
  char buf[ERRLEN];
  TsnetErrmsg(sd, buf, sizeof buf);
  return make_str(env, buf);
}

// (sd) -> "ip4,ip6" or null on error
static napi_value js_getips(napi_env env, napi_callback_info info) {
  napi_value argv[1], nul;
  int sd;
  if (!get_args(env, info, 1, argv) || !get_int(env, argv[0], &sd)) return NULL;
  char buf[256];
  if (TsnetGetIps(sd, buf, sizeof buf) != 0) {
    napi_get_null(env, &nul);
    return nul;
  }
  return make_str(env, buf);
}

// Calls that write one fd: return it, or -1 on error (read errmsg).
static napi_value js_log_pipe(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  int sd, fd = -1;
  if (!get_args(env, info, 1, argv) || !get_int(env, argv[0], &sd)) return NULL;
  return make_int(env, TsnetLogPipe(sd, &fd) == 0 ? fd : -1);
}

static napi_value js_close_async(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  int sd, fd = -1;
  if (!get_args(env, info, 1, argv) || !get_int(env, argv[0], &sd)) return NULL;
  return make_int(env, TsnetCloseAsync(sd, &fd) == 0 ? fd : -1);
}

// (sd, network, addr) -> listener fd, or -1
static napi_value js_listen(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  int sd, fd = -1;
  char *network = NULL, *addr = NULL;
  if (!get_args(env, info, 3, argv) || !get_int(env, argv[0], &sd) || !get_str(env, argv[1], &network)) return NULL;
  if (!get_str(env, argv[2], &addr)) {
    free(network);
    return NULL;
  }
  int rc = TsnetListen(sd, network, addr, &fd);
  free(network);
  free(addr);
  return make_int(env, rc == 0 ? fd : -1);
}

// (listener fd, conn fd) -> peer IP ("" on error)
static napi_value js_remote_addr(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  int ln, conn;
  if (!get_args(env, info, 2, argv) || !get_int(env, argv[0], &ln) || !get_int(env, argv[1], &conn)) return NULL;
  char buf[64] = {0};
  if (TsnetGetRemoteAddr(ln, conn, buf, sizeof buf) != 0) buf[0] = 0;
  return make_str(env, buf);
}

// (sd) -> { addr, proxyCred, localAPICred } or null on error
static napi_value js_loopback(napi_env env, napi_callback_info info) {
  napi_value argv[1], obj, nul;
  int sd;
  if (!get_args(env, info, 1, argv) || !get_int(env, argv[0], &sd)) return NULL;
  char addr[128], proxy[33], local[33];
  if (TsnetLoopback(sd, addr, sizeof addr, proxy, local) != 0) {
    napi_get_null(env, &nul);
    return nul;
  }
  CHECK(env, napi_create_object(env, &obj));
  napi_value a = make_str(env, addr), p = make_str(env, proxy), l = make_str(env, local);
  if (!a || !p || !l) return NULL;
  CHECK(env, napi_set_named_property(env, obj, "addr", a));
  CHECK(env, napi_set_named_property(env, obj, "proxyCred", p));
  CHECK(env, napi_set_named_property(env, obj, "localAPICred", l));
  return obj;
}

static napi_value js_cancel_op(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  int sd;
  long long id;
  if (!get_args(env, info, 2, argv) || !get_int(env, argv[0], &sd) || !get_i64(env, argv[1], &id)) return NULL;
  return make_int(env, TsnetCancelOp(sd, id));
}

static napi_value js_set_no_logs_no_support(napi_env env, napi_callback_info info) {
  TsnetSetNoLogsNoSupport();
  return NULL;
}

static napi_value js_close_fd(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  int fd;
  if (!get_args(env, info, 1, argv) || !get_int(env, argv[0], &fd)) return NULL;
  return make_int(env, close(fd));
}

static napi_value js_shutdown_fd(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  int fd;
  if (!get_args(env, info, 1, argv) || !get_int(env, argv[0], &fd)) return NULL;
  return make_int(env, shutdown(fd, SHUT_RDWR));
}

// ---------------------------------------------------------------------------
// Blocking calls as async work. Each resolves with its result, or rejects with
// an Error whose message is the library's error text (possibly empty) and whose
// `code` is the C return code.

typedef enum { OP_UP, OP_DIAL, OP_LISTEN_TLS, OP_ACCEPT, OP_WHOIS } op_kind;

typedef struct {
  napi_async_work work;
  napi_deferred deferred;
  op_kind kind;
  int sd;  // server, or the listener fd for OP_ACCEPT
  long long id;
  char* network;
  char* addr;
  int rc;
  int fd;
  char* json;
  char err[ERRLEN];
} op_t;

static void op_free(op_t* op) {
  free(op->network);
  free(op->addr);
  if (op->json) TsnetFree(op->json);
  free(op);
}

static void op_execute(napi_env env, void* data) {
  op_t* op = data;
  op->err[0] = 0;
  switch (op->kind) {
    case OP_UP:
      op->rc = TsnetUpOp(op->sd, op->id, op->err, sizeof op->err);
      break;
    case OP_DIAL:
      op->rc = TsnetDialOp(op->sd, op->network, op->addr, op->id, &op->fd, op->err, sizeof op->err);
      break;
    case OP_LISTEN_TLS:
      op->rc = TsnetListenTLS(op->sd, op->network, op->addr, &op->fd);
      if (op->rc != 0) TsnetErrmsg(op->sd, op->err, sizeof op->err);
      break;
    case OP_ACCEPT:
      // A listener has no error slot of its own; the JS side asks the server.
      op->rc = TsnetAccept(op->sd, &op->fd);
      break;
    case OP_WHOIS:
      op->rc = TsnetWhoIs(op->sd, op->addr, &op->json);
      if (op->rc != 0) TsnetErrmsg(op->sd, op->err, sizeof op->err);
      break;
  }
}

static void op_complete(napi_env env, napi_status status, void* data) {
  op_t* op = data;
  napi_value result = NULL;
  bool ok = status == napi_ok && op->rc == 0;
  if (ok) {
    switch (op->kind) {
      case OP_UP:
        napi_get_undefined(env, &result);
        break;
      case OP_DIAL:
      case OP_LISTEN_TLS:
      case OP_ACCEPT:
        napi_create_int32(env, op->fd, &result);
        break;
      case OP_WHOIS:
        if (op->json) napi_create_string_utf8(env, op->json, NAPI_AUTO_LENGTH, &result);
        else napi_get_null(env, &result);
        break;
    }
    napi_resolve_deferred(env, op->deferred, result);
  } else {
    napi_value msg, code;
    napi_create_string_utf8(env, status == napi_ok ? op->err : "async work failed", NAPI_AUTO_LENGTH, &msg);
    napi_create_error(env, NULL, msg, &result);
    napi_create_int32(env, op->rc, &code);
    napi_set_named_property(env, result, "code", code);
    napi_reject_deferred(env, op->deferred, result);
  }
  napi_delete_async_work(env, op->work);
  op_free(op);
}

// Queues op and returns its promise; frees op and returns NULL on failure.
static napi_value op_start(napi_env env, op_t* op, const char* name) {
  napi_value promise, resource_name;
  if (napi_create_promise(env, &op->deferred, &promise) != napi_ok ||
      napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &resource_name) != napi_ok ||
      napi_create_async_work(env, NULL, resource_name, op_execute, op_complete, op, &op->work) != napi_ok) {
    op_free(op);
    throw_last_error(env);
    return NULL;
  }
  if (napi_queue_async_work(env, op->work) != napi_ok) {
    napi_delete_async_work(env, op->work);
    op_free(op);
    throw_last_error(env);
    return NULL;
  }
  return promise;
}

static op_t* op_new(napi_env env, op_kind kind) {
  op_t* op = calloc(1, sizeof *op);
  if (!op) {
    napi_throw_error(env, NULL, "tsnet-node: out of memory");
    return NULL;
  }
  op->kind = kind;
  op->fd = -1;
  return op;
}

// (sd, id) -> Promise<void>
static napi_value js_up_op(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  int sd;
  long long id;
  if (!get_args(env, info, 2, argv) || !get_int(env, argv[0], &sd) || !get_i64(env, argv[1], &id)) return NULL;
  op_t* op = op_new(env, OP_UP);
  if (!op) return NULL;
  op->sd = sd;
  op->id = id;
  return op_start(env, op, "tsnet.up");
}

// (sd, network, addr, id) -> Promise<conn fd>
static napi_value js_dial_op(napi_env env, napi_callback_info info) {
  napi_value argv[4];
  int sd;
  long long id;
  if (!get_args(env, info, 4, argv) || !get_int(env, argv[0], &sd) || !get_i64(env, argv[3], &id)) return NULL;
  op_t* op = op_new(env, OP_DIAL);
  if (!op) return NULL;
  op->sd = sd;
  op->id = id;
  if (!get_str(env, argv[1], &op->network) || !get_str(env, argv[2], &op->addr)) {
    op_free(op);
    return NULL;
  }
  return op_start(env, op, "tsnet.dial");
}

// (sd, network, addr) -> Promise<listener fd>
static napi_value js_listen_tls(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  int sd;
  if (!get_args(env, info, 3, argv) || !get_int(env, argv[0], &sd)) return NULL;
  op_t* op = op_new(env, OP_LISTEN_TLS);
  if (!op) return NULL;
  op->sd = sd;
  if (!get_str(env, argv[1], &op->network) || !get_str(env, argv[2], &op->addr)) {
    op_free(op);
    return NULL;
  }
  return op_start(env, op, "tsnet.listenTLS");
}

// (listener fd) -> Promise<conn fd>
static napi_value js_accept(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  int ln;
  if (!get_args(env, info, 1, argv) || !get_int(env, argv[0], &ln)) return NULL;
  op_t* op = op_new(env, OP_ACCEPT);
  if (!op) return NULL;
  op->sd = ln;
  return op_start(env, op, "tsnet.accept");
}

// (sd, addr) -> Promise<WhoIsResponse JSON string>
static napi_value js_whois(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  int sd;
  if (!get_args(env, info, 2, argv) || !get_int(env, argv[0], &sd)) return NULL;
  op_t* op = op_new(env, OP_WHOIS);
  if (!op) return NULL;
  op->sd = sd;
  if (!get_str(env, argv[1], &op->addr)) {
    op_free(op);
    return NULL;
  }
  return op_start(env, op, "tsnet.whois");
}

// ---------------------------------------------------------------------------

#define FN(name, fn) {name, NULL, fn, NULL, NULL, NULL, napi_enumerable, NULL}

NAPI_MODULE_INIT() {
  napi_property_descriptor props[] = {
      FN("newServer", js_new),
      FN("close", js_close),
      FN("setDir", js_set_dir),
      FN("setHostname", js_set_hostname),
      FN("setAuthKey", js_set_authkey),
      FN("setControlURL", js_set_control_url),
      FN("setAdvertiseTags", js_set_advertise_tags),
      FN("setEphemeral", js_set_ephemeral),
      FN("setLogFd", js_set_logfd),
      FN("errmsg", js_errmsg),
      FN("getIps", js_getips),
      FN("logPipe", js_log_pipe),
      FN("closeAsync", js_close_async),
      FN("listen", js_listen),
      FN("remoteAddr", js_remote_addr),
      FN("loopback", js_loopback),
      FN("cancelOp", js_cancel_op),
      FN("setNoLogsNoSupport", js_set_no_logs_no_support),
      FN("closeFd", js_close_fd),
      FN("shutdownFd", js_shutdown_fd),
      FN("upOp", js_up_op),
      FN("dialOp", js_dial_op),
      FN("listenTLS", js_listen_tls),
      FN("accept", js_accept),
      FN("whois", js_whois),
  };
  if (napi_define_properties(env, exports, sizeof props / sizeof props[0], props) != napi_ok) {
    throw_last_error(env);
    return NULL;
  }
  return exports;
}
