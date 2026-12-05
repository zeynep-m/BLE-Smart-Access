set(srcs "main.c"
         "gatt_svr.c" "relay.c" "door_config.c")

idf_component_register(SRCS "${srcs}"
                       INCLUDE_DIRS ".")
