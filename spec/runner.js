process.env.SILENT = '1';

require('./armadietto/oauth_spec');
require('./armadietto/signup_spec');
require('./armadietto/storage_spec');
require('./armadietto/a_root_spec');
require('./armadietto/a_not_found_spec');
require('./armadietto/a_static_spec');
require('./armadietto/a_signup_spec');
require('./armadietto/a_web_finger.spec');
require('./armadietto/a_oauth_spec');
require('./armadietto/a_storage_spec');

require('./stores/file_tree_spec');
// require('./stores/redis_spec');

require('./normalizeETag.spec');
require('./store_handlers/mock_S3_store_handler.spec');

require('./modular/m_root.spec');
require('./modular/m_not_found.spec');
require('./modular/robots.txt.spec');
require('./modular/m_static.spec');
require('./modular/request_invite.spec');
require('./modular/account.spec');
require('./modular/m_web_finger.spec');
require('./modular/m_oauth.spec');
require('./modular/m_storage_common.spec');
require('./modular/admin.spec');
require('./modular/protocols.spec');
require('./modular/updateSessionPrivileges.spec');
require('./modular/rejectIfOverloaded.spec');
require('./modular/workloadLog.spec');

// If a local S3 store isn't running and configured, tests are run using a shared public account on play.min.io
// require('./streaming_stores/S3.spec');
