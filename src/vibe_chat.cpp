#include "vibe_chat.h"

#include <logonomic_cli_addon/host_simulator.h>
#include <logonomic_cli_addon/launcher_utilities.h>
#include <logonomic_cli_addon/package_source.h>

#include <algorithm>
#include <filesystem>

namespace vibe {
namespace addon = logonomic::cli_addon;
namespace fs = std::filesystem;

namespace {

std::string posix_word(std::string_view value)
{
    std::string result = "'";
    for (const char character : value) {
        result += character == '\'' ? "'\"'\"'" : std::string(1, character);
    }
    return result + "'";
}

std::optional<fs::path> registration(const addon::Session_chat_target& target, addon::Invocation_context& context)
{
    if (context.cancel_requested() || !target.binding.is_object() || target.binding.as_object().size() != 1) {
        return std::nullopt;
    }
    const auto* value = target.binding.find("directory");
    if (!value || !value->is_string() || value->as_string().find('\0') != std::string::npos) {
        return std::nullopt;
    }
    const auto path = addon::path_from_utf8(value->as_string());
    return path.is_absolute() ? std::optional(path / "native-chat.json") : std::nullopt;
}

} // namespace

void prepare_chat(const addon::Prepare_request& request, addon::Launch_patch& patch, addon::Invocation_context& context)
{
    if (!request.session_chat) {
        return;
    }
    patch.session_chat = addon::Session_chat_preparation{
        false, addon::Json_value::object(), "vibe_chat_requires_native_private_stdio_launch"};
    const auto invocation = addon::literal_launcher_invocation(request.launcher,
        request.launch_environment->platform_id, request.launcher_argv);
    if (!invocation || request.launcher.runner_key != addon::k_runner_direct) {
        return;
    }
    const auto name = addon::lower(addon::base_name(invocation->argv.front()));
    if (name != "vibe-rs" && name != "vibe-rs.exe") {
        return;
    }
    const auto environment = addon::environment_pairs(request.launch_environment->effective_environment);
    const auto command = addon::environment_value(environment, "VIBE_APP_SERVER_CMD");
    // Rust parses this value with POSIX shlex on every platform. Reuse the
    // SDK's conservative literal POSIX grammar, independently of the original
    // Direct launcher grammar. No shell is launched and assignments are not
    // meaningful in this native full-command setting.
    const auto server_command = addon::literal_launcher_invocation(
        {command, addon::k_runner_bash, {}}, "linux-x86_64");
    if (!server_command || !server_command->environment_names.empty() ||
        !addon::environment_value(environment, "VIBE_REPLAY_FIXTURE").empty() ||
        !addon::environment_value(environment, "VIBE_REPLAY_BIN").empty())
    {
        return;
    }
    const auto& native_argv = server_command->argv;
    // The user's existing full-command override already selects the private
    // stdio server. Do not disable shared mode or replace a wheel launcher.
    const auto server_name = addon::lower(addon::base_name(native_argv.front()));
    if ((server_name != "vibe-app-server" && server_name != "vibe-app-server.exe") ||
        std::any_of(native_argv.begin() + 1, native_argv.end(), [](const auto& value) {
            return value != "--cli-plugins";
        }))
    {
        return;
    }
    for (const std::string_view asset : {"assets/vibe-chat.mjs", "assets/session_chat_native_endpoint.mjs"}) {
        if (std::find(request.declared_assets.begin(), request.declared_assets.end(), asset) == request.declared_assets.end()) {
            patch.session_chat->reason = "vibe_chat_assets_unavailable";
            return;
        }
    }
    const auto node = addon::resolve_program("node", environment, request.working_directory);
    const auto server = addon::resolve_program(native_argv.front(), environment, request.working_directory);
    if (!node || !server || !addon::native_image(*node)) {
        patch.session_chat->reason = "vibe_chat_node_or_app_server_unavailable";
        return;
    }
    const auto node_version = addon::probe({addon::path_to_utf8(*node), "--version"}, environment,
        request.working_directory, 5000, context);
    if (!node_version || !node_version->output.starts_with('v') ||
        !addon::version_is_at_least(addon::trim(node_version->output).substr(1), 18, 0, 0))
    {
        patch.session_chat->reason = "vibe_chat_node_version_unavailable";
        return;
    }
    const auto own_environment = addon::current_process_environment();
    const auto package_root = addon::path_from_utf8(addon::environment_value(own_environment, addon::k_env_package_root));
    const auto scratch = addon::path_from_utf8(addon::environment_value(own_environment, "LOGONOMIC_ADDON_SCRATCH_DIR"));
    if (!package_root.is_absolute() || !scratch.is_absolute()) {
        patch.session_chat->reason = "vibe_chat_custody_unavailable";
        return;
    }
    const auto directory = scratch / ("vibe-chat-" + addon::random_nonce_hex());
    std::error_code error;
    if (!fs::create_directory(directory, error)) {
        patch.session_chat->reason = "vibe_chat_directory_unavailable";
        return;
    }
    fs::permissions(directory, fs::perms::owner_all, fs::perm_options::replace, error);
    if (error) {
        fs::remove(directory, error);
        patch.session_chat->reason = "vibe_chat_directory_unavailable";
        return;
    }
    auto encoded_argv = addon::Json_value::array();
    for (const auto& argument : native_argv) {
        encoded_argv.as_array().emplace_back(argument);
    }
    auto candidate = patch;
    candidate.set.emplace_back("VIBE_APP_SERVER_CMD", posix_word(addon::path_to_utf8(*node)) + " " +
        posix_word(addon::path_to_utf8(package_root / "assets/vibe-chat.mjs")));
    candidate.set.emplace_back("VNM_VIBE_CHAT_NATIVE_ARGV", addon::serialize_json(encoded_argv));
    candidate.set.emplace_back("VNM_VIBE_CHAT_ORIGINAL_COMMAND", command);
    candidate.set.emplace_back("VNM_VIBE_CHAT_DIRECTORY", addon::path_to_utf8(directory));
    auto binding = addon::Json_value::object();
    binding.set("directory", addon::Json_value(addon::path_to_utf8(directory)));
    candidate.session_chat = addon::Session_chat_preparation{true, std::move(binding), {}};
    addon::Contract_failure failure;
    if (!addon::validate_launch_patch(candidate, request.declared_assets, {}, &failure)) {
        fs::remove(directory, error);
        patch.session_chat->reason = "vibe_chat_launch_invalid";
        return;
    }
    patch = std::move(candidate);
}

Chat_provider::Chat_provider() : m_native(registration) {}
void Chat_provider::handle(addon::Invocation_context& context) { m_native.handle(context); }

} // namespace vibe
