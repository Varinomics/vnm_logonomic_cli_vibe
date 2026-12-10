#include "logonomic_cli_addon/package_source.h"
#include "logonomic_cli_addon/session_chat.h"
#include "logonomic_cli_addon/sidecar.h"

#include <fstream>
#include <iostream>
#include <iterator>
#include <stdexcept>
#include <string>

int main(int argc, char* argv[])
{
    namespace addon = logonomic::cli_addon;
    try {
        if (argc != 2) throw std::runtime_error("Expected the packaged session-chat sidecar");
        std::ifstream input(addon::path_from_utf8(argv[1]), std::ios::binary);
        if (!input) throw std::runtime_error("Could not open the packaged session-chat sidecar");
        const std::string bytes{std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()};
        if (input.bad()) throw std::runtime_error("Could not read the packaged session-chat sidecar");
        addon::Contract_failure failure;
        const auto sidecar = addon::parse_sidecar(bytes, &failure);
        if (!sidecar || sidecar->capability_id != "session-chat" || sidecar->version != 2) {
            throw std::runtime_error("Packaged session-chat identity is invalid: " + failure.detail);
        }
        const auto declaration = addon::decode_session_chat_declaration(sidecar->payload, &failure);
        if (!declaration) {
            throw std::runtime_error("Actual host rejects the packaged session-chat declaration: " + failure.detail);
        }
        if (!declaration->environment_names.empty()) {
            throw std::runtime_error("Vibe chat needs only its private prepared binding");
        }
        std::cout << "Packaged session-chat declaration is admitted by the SDK decoder\n";
        return 0;
    }
    catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
