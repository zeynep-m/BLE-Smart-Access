set(srcs "main.c"
         "gatt_svr.c" "relay.c" "door_config.c" "access_log.c" "unlock_req.c" "challenge.c" "door_sync.c")

idf_component_register(SRCS "${srcs}"
                       INCLUDE_DIRS ".")
