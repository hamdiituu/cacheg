/* A stand-in for the Redis JSON module, for tests on servers without it.
 * It has the real type name and the root forms of JSON.SET and JSON.GET.
 * Like the real module, replacing a document drops its expiry. It stores the
 * text as sent, so it cannot show how the real module reformats a document. */
#include <string.h>
#include "redismodule.h"

static RedisModuleType *Json;

static void Release(void *value) { RedisModule_FreeString(NULL, value); }
static void Save(RedisModuleIO *io, void *value) { RedisModule_SaveString(io, value); }
static void *Load(RedisModuleIO *io, int version) {
    REDISMODULE_NOT_USED(version);
    return RedisModule_LoadString(io);
}

static int Set(RedisModuleCtx *ctx, RedisModuleString **argv, int argc) {
    if (argc != 4) return RedisModule_WrongArity(ctx);
    if (strcmp(RedisModule_StringPtrLen(argv[2], NULL), "$")) return RedisModule_ReplyWithError(ctx, "ERR only the root");
    RedisModuleKey *key = RedisModule_OpenKey(ctx, argv[1], REDISMODULE_READ | REDISMODULE_WRITE);
    if (RedisModule_KeyType(key) != REDISMODULE_KEYTYPE_EMPTY && RedisModule_ModuleTypeGetType(key) != Json)
        return RedisModule_ReplyWithError(ctx, REDISMODULE_ERRORMSG_WRONGTYPE);
    RedisModule_ModuleTypeSetValue(key, Json, RedisModule_CreateStringFromString(NULL, argv[3]));
    RedisModule_CloseKey(key);
    RedisModule_ReplicateVerbatim(ctx);
    return RedisModule_ReplyWithSimpleString(ctx, "OK");
}

static int Get(RedisModuleCtx *ctx, RedisModuleString **argv, int argc) {
    if (argc != 2) return RedisModule_WrongArity(ctx);
    RedisModuleKey *key = RedisModule_OpenKey(ctx, argv[1], REDISMODULE_READ);
    if (!key) return RedisModule_ReplyWithNull(ctx);
    if (RedisModule_ModuleTypeGetType(key) != Json) return RedisModule_ReplyWithError(ctx, REDISMODULE_ERRORMSG_WRONGTYPE);
    return RedisModule_ReplyWithString(ctx, RedisModule_ModuleTypeGetValue(key));
}

int RedisModule_OnLoad(RedisModuleCtx *ctx, RedisModuleString **argv, int argc) {
    REDISMODULE_NOT_USED(argv);
    REDISMODULE_NOT_USED(argc);
    if (RedisModule_Init(ctx, "ReJSON", 1, REDISMODULE_APIVER_1) == REDISMODULE_ERR) return REDISMODULE_ERR;
    RedisModuleTypeMethods methods = {
        .version = REDISMODULE_TYPE_METHOD_VERSION, .rdb_load = Load, .rdb_save = Save, .free = Release,
    };
    Json = RedisModule_CreateDataType(ctx, "ReJSON-RL", 0, &methods);
    if (!Json) return REDISMODULE_ERR;
    if (RedisModule_CreateCommand(ctx, "JSON.SET", Set, "write deny-oom", 1, 1, 1) == REDISMODULE_ERR) return REDISMODULE_ERR;
    return RedisModule_CreateCommand(ctx, "JSON.GET", Get, "readonly", 1, 1, 1);
}
