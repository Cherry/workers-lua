/* Identifies a lua.wasm build, so a snapshot can't be restored into another, whose memory layout would differ */
#include <stdint.h>

__attribute__((export_name("wl_build_id"))) uint32_t wl_build_id(void) {
	return WL_BUILD_ID;
}
